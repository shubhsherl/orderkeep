// Mounted at /admin/api/customers. Create, update, suspend/reactivate, and
// invite distributors. Nothing here ever hard-deletes a customer row — a
// removed distributor is `suspended`, keeping their order/activity history
// intact for support and compliance review.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity } from "../../activity/record";
import { normalizeEmail, phoneKey } from "../../data/normalize";
import { authCrypto } from "../../security/crypto";
import type { AdminEnv } from "./access";

export const INVITE_ENROLL_TTL_SECONDS = 7 * 24 * 60 * 60;
export const INVITE_RECOVER_TTL_SECONDS = 24 * 60 * 60;

// 2-digit state code, 10-char PAN, 1-digit entity code, literal 'Z', 1-char checksum.
const GSTIN_PATTERN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const createInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(32).optional(),
  email: z.string().trim().max(320).optional(),
  gstin: z.string().trim().toUpperCase().max(15).nullable().optional(),
  priceTierId: z.string().max(64).nullable().optional(),
}).refine((value) => Boolean(value.phone ?? value.email), {
  message: "A customer needs a phone number or an email address to sign in",
});

// Phone and email are never nullable here — clearing both would leave a customer with no way to sign
// in, and clearing just one risks the same if the other was never set. Replace with a new value instead.
const updateInput = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().max(32).optional(),
  email: z.string().trim().max(320).optional(),
  gstin: z.string().trim().toUpperCase().max(15).nullable().optional(),
  priceTierId: z.string().max(64).nullable().optional(),
});

const statusInput = z.strictObject({ status: z.enum(["active", "suspended"]) });

interface CustomerRow {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  gstin: string | null;
  status: string;
  price_tier_id: string | null;
  invite_only_accepted_at: number | null;
  created_at: number;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function requireCustomerRow(db: D1Database, id: string): Promise<CustomerRow> {
  const row = await db.prepare(
    "SELECT id, name, phone, email, gstin, status, price_tier_id, invite_only_accepted_at, created_at FROM customers WHERE id = ?",
  ).bind(id).first<CustomerRow>();
  if (!row) throw new HTTPException(404, { message: "Customer not found" });
  return row;
}

async function requirePriceTier(db: D1Database, id: string): Promise<void> {
  const row = await db.prepare("SELECT id FROM price_tiers WHERE id = ?").bind(id).first();
  if (!row) throw new HTTPException(400, { message: "That price tier does not exist" });
}

/** D1's own message for a UNIQUE violation; translated so a duplicate phone/email reads as a 409, not a 500. */
function throwUniqueConflictOr(error: unknown): never {
  if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
    throw new HTTPException(409, { message: "A customer with that phone number or email already exists" });
  }
  throw error;
}

export const customersRouter = new Hono<AdminEnv>();

customersRouter.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, phone, email, status, price_tier_id FROM customers ORDER BY created_at DESC",
  ).all();
  return c.json({ customers: results });
});

customersRouter.post("/", async (c) => {
  const input = createInput.parse(await c.req.json());
  const phone = input.phone !== undefined ? phoneKey(input.phone) : undefined;
  if (input.phone !== undefined && phone === null) throw new HTTPException(400, { message: "Enter a valid phone number" });
  const email = input.email !== undefined ? normalizeEmail(input.email) : undefined;
  if (input.email !== undefined && email === null) throw new HTTPException(400, { message: "Enter a valid email address" });
  if (input.gstin && !GSTIN_PATTERN.test(input.gstin)) throw new HTTPException(400, { message: "Enter a valid GSTIN" });
  if (input.priceTierId) await requirePriceTier(c.env.DB, input.priceTierId);

  const id = `cust_${crypto.randomUUID()}`;
  try {
    await c.env.DB.prepare(
      "INSERT INTO customers (id, name, phone, email, gstin, price_tier_id) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(id, input.name, phone ?? null, email ?? null, input.gstin ?? null, input.priceTierId ?? null).run();
  } catch (error) {
    throwUniqueConflictOr(error);
  }
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "customer", action: "created",
    target: { type: "customer", id, label: input.name },
  });
  return c.json({ customer: await requireCustomerRow(c.env.DB, id) }, 201);
});

customersRouter.get("/:id", async (c) => c.json({ customer: await requireCustomerRow(c.env.DB, c.req.param("id")) }));

customersRouter.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const current = await requireCustomerRow(c.env.DB, id);
  const input = updateInput.parse(await c.req.json());

  const sets: string[] = [];
  const values: (string | null)[] = [];
  if (input.name !== undefined) { sets.push("name = ?"); values.push(input.name); }
  if (input.phone !== undefined) {
    const phone = phoneKey(input.phone);
    if (phone === null) throw new HTTPException(400, { message: "Enter a valid phone number" });
    sets.push("phone = ?"); values.push(phone);
  }
  if (input.email !== undefined) {
    const email = normalizeEmail(input.email);
    if (email === null) throw new HTTPException(400, { message: "Enter a valid email address" });
    sets.push("email = ?"); values.push(email);
  }
  if (input.gstin !== undefined) {
    if (input.gstin !== null && !GSTIN_PATTERN.test(input.gstin)) throw new HTTPException(400, { message: "Enter a valid GSTIN" });
    sets.push("gstin = ?"); values.push(input.gstin);
  }
  if (input.priceTierId !== undefined) {
    if (input.priceTierId !== null) await requirePriceTier(c.env.DB, input.priceTierId);
    sets.push("price_tier_id = ?"); values.push(input.priceTierId);
  }
  if (sets.length === 0) throw new HTTPException(400, { message: "Nothing to update" });

  try {
    await c.env.DB.prepare(`UPDATE customers SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  } catch (error) {
    throwUniqueConflictOr(error);
  }
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "customer", action: "updated",
    target: { type: "customer", id, label: current.name },
  });
  return c.json({ customer: await requireCustomerRow(c.env.DB, id) });
});

// Separate from the profile PATCH: a distributor's status is a state transition with its own rule
// (reaching "active" needs a prior invite acceptance), not a field like name or GSTIN.
customersRouter.post("/:id/status", async (c) => {
  const id = c.req.param("id");
  const current = await requireCustomerRow(c.env.DB, id);
  const input = statusInput.parse(await c.req.json());
  if (input.status === "active" && !current.invite_only_accepted_at) {
    throw new HTTPException(409, { message: "This customer must accept an invite before they can be made active" });
  }
  if (current.status !== input.status) {
    await c.env.DB.prepare("UPDATE customers SET status = ? WHERE id = ?").bind(input.status, id).run();
    await recordActivity(c.env.DB, {
      actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "customer",
      action: input.status === "suspended" ? "suspended" : "reactivated",
      target: { type: "customer", id, label: current.name },
    });
  }
  return c.json({ customer: await requireCustomerRow(c.env.DB, id) });
});

// Issues a fresh invite/recovery link and silently revokes whatever unredeemed one preceded it, so at
// most one link for this customer is ever live — resending never leaves two valid links in the wild.
// The plaintext `code` is returned once, here, for the admin to forward over WhatsApp/email by hand
// (automatic invite delivery is a later phase); nothing stores it — only its HMAC does.
customersRouter.post("/:id/invites", async (c) => {
  const id = c.req.param("id");
  const customer = await requireCustomerRow(c.env.DB, id);
  const keys = authCrypto(c.env.TOKEN_HASH_SECRET);
  const purpose: "enroll" | "recover" = customer.invite_only_accepted_at ? "recover" : "enroll";
  const ttlSeconds = purpose === "enroll" ? INVITE_ENROLL_TTL_SECONDS : INVITE_RECOVER_TTL_SECONDS;
  const at = nowSeconds();
  const expiresAt = at + ttlSeconds;
  const code = keys.token();
  const inviteId = `invite_${crypto.randomUUID()}`;
  const codeHash = await keys.mac("invite", code);

  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE invite_codes SET revoked_at = ? WHERE customer_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL",
    ).bind(at, id),
    c.env.DB.prepare(
      "INSERT INTO invite_codes (id, customer_id, code_hash, purpose, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(inviteId, id, codeHash, purpose, expiresAt),
  ]);
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "customer", action: "invite_issued",
    target: { type: "customer", id, label: customer.name }, details: { purpose },
  });
  return c.json({ invite: { id: inviteId, code, purpose, expiresAt } }, 201);
});

customersRouter.get("/:id/invites", async (c) => {
  const id = c.req.param("id");
  await requireCustomerRow(c.env.DB, id);
  const { results } = await c.env.DB.prepare(
    "SELECT id, purpose, expires_at, redeemed_at, revoked_at, created_at FROM invite_codes WHERE customer_id = ? ORDER BY created_at DESC",
  ).bind(id).all();
  return c.json({ invites: results });
});

customersRouter.post("/:id/invites/:inviteId/revoke", async (c) => {
  const id = c.req.param("id");
  const inviteId = c.req.param("inviteId");
  await requireCustomerRow(c.env.DB, id);
  const result = await c.env.DB.prepare(
    "UPDATE invite_codes SET revoked_at = ? WHERE id = ? AND customer_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL",
  ).bind(nowSeconds(), inviteId, id).run();
  if (result.meta.changes === 0) throw new HTTPException(404, { message: "No revocable invite with that id" });
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "customer", action: "invite_revoked",
    target: { type: "customer", id },
  });
  return c.json({ revoked: true });
});

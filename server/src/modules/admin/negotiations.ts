// Mounted at /admin/api/negotiations. Resolves a customer's price-negotiation ask into either a real
// (credit) order at the agreed price, or a rejection. There's no separate "draft order" concept —
// approving *is* placing the order, with the admin in full control of every line's price; see
// `createAdminOrder` in `./orders`.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity } from "../../activity/record";
import { enrichNegotiationItems, type NegotiationItem } from "../orders/negotiations";
import type { AdminEnv } from "./access";
import { createAdminOrder } from "./orders";

const negotiationApproveInput = z.strictObject({
  items: z.array(z.strictObject({
    productId: z.string().trim().min(1).max(64),
    quantity: z.int().positive().max(10_000),
    rateCents: z.int().nonnegative(),
  })).min(1).max(200),
  notes: z.string().trim().max(2000).nullable().optional(),
});

const negotiationRejectInput = z.strictObject({
  note: z.string().trim().max(2000).nullable().optional(),
});

interface NegotiationRow {
  id: string;
  customer_id: string;
  items_json: string;
  status: string;
  resulting_order_id: string | null;
  created_at: number;
}

export const negotiationsRouter = new Hono<AdminEnv>();

negotiationsRouter.get("/", async (c) => {
  const status = c.req.query("status");
  const { results } = await c.env.DB.prepare(
    `SELECT n.id, n.customer_id, c.name AS customer_name, n.items_json, n.status, n.resulting_order_id, n.created_at
     FROM price_negotiation_requests n JOIN customers c ON c.id = n.customer_id
     ${status ? "WHERE n.status = ?" : ""}
     ORDER BY n.created_at DESC`,
  ).bind(...(status ? [status] : [])).all<NegotiationRow & { customer_name: string }>();

  const negotiations = await Promise.all(results.map(async (row) => ({
    id: row.id, customerId: row.customer_id, customerName: row.customer_name, status: row.status,
    resultingOrderId: row.resulting_order_id, createdAt: row.created_at,
    items: await enrichNegotiationItems(c.env.DB, JSON.parse(row.items_json) as NegotiationItem[]),
  })));
  return c.json({ negotiations });
});

negotiationsRouter.get("/:id", async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT n.id, n.customer_id, c.name AS customer_name, c.phone, c.email, n.items_json, n.status,
            n.resulting_order_id, n.created_at
     FROM price_negotiation_requests n JOIN customers c ON c.id = n.customer_id WHERE n.id = ?`,
  ).bind(c.req.param("id")).first<NegotiationRow & { customer_name: string; phone: string | null; email: string | null }>();
  if (!row) throw new HTTPException(404, { message: "Negotiation request not found" });

  return c.json({
    negotiation: {
      id: row.id, status: row.status, resultingOrderId: row.resulting_order_id, createdAt: row.created_at,
      customer: { id: row.customer_id, name: row.customer_name, phone: row.phone, email: row.email },
      items: await enrichNegotiationItems(c.env.DB, JSON.parse(row.items_json) as NegotiationItem[]),
    },
  });
});

// Claims the request (pending -> approved) with a conditional UPDATE *before* creating the order, so
// a double-click or a retried request can never place two orders for the same ask — the same
// claim-before-act shape as the Razorpay webhook's settlement_token (modules/payments/webhook.ts).
// If order creation fails after the claim, the request is left approved with no resulting order
// rather than risking a duplicate — a state an admin can see and fix by hand, not something that
// happens silently.
negotiationsRouter.post("/:id/approve", async (c) => {
  const id = c.req.param("id");
  const negotiation = await c.env.DB.prepare(
    "SELECT customer_id FROM price_negotiation_requests WHERE id = ?",
  ).bind(id).first<{ customer_id: string }>();
  if (!negotiation) throw new HTTPException(404, { message: "Negotiation request not found" });

  const input = negotiationApproveInput.parse(await c.req.json());
  const adminId = c.get("adminId");

  const claim = await c.env.DB.prepare(
    "UPDATE price_negotiation_requests SET status = 'approved' WHERE id = ? AND status = 'pending'",
  ).bind(id).run();
  if (claim.meta.changes === 0) throw new HTTPException(409, { message: "This request is no longer pending" });

  const orderId = await createAdminOrder(
    c.env.DB, { customerId: negotiation.customer_id, items: input.items, notes: input.notes }, adminId,
  );
  await c.env.DB.prepare(
    "UPDATE price_negotiation_requests SET resulting_order_id = ? WHERE id = ?",
  ).bind(orderId, id).run();
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: adminId }, channel: "admin", category: "negotiation", action: "approved",
    target: { type: "negotiation", id, label: orderId },
  });

  return c.json({ negotiation: { id, status: "approved", resultingOrderId: orderId } });
});

negotiationsRouter.post("/:id/reject", async (c) => {
  const id = c.req.param("id");
  const input = negotiationRejectInput.parse(await c.req.json());

  const claim = await c.env.DB.prepare(
    "UPDATE price_negotiation_requests SET status = 'rejected' WHERE id = ? AND status = 'pending'",
  ).bind(id).run();
  if (claim.meta.changes === 0) {
    const exists = await c.env.DB.prepare("SELECT 1 FROM price_negotiation_requests WHERE id = ?").bind(id).first();
    throw new HTTPException(exists ? 409 : 404, {
      message: exists ? "This request is no longer pending" : "Negotiation request not found",
    });
  }

  const adminId = c.get("adminId");
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: adminId }, channel: "admin", category: "negotiation", action: "rejected",
    target: { type: "negotiation", id }, details: input.note ? { note: input.note } : undefined,
  });

  return c.json({ negotiation: { id, status: "rejected" } });
});

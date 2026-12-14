// Mounted at /admin/api/orders. Order queue, status transitions, tracking, and document uploads —
// the admin side of `modules/orders/routes.ts`. Every status change is appended to
// `order_status_history`, never overwritten: that table is the one place "what happened and when"
// survives for support and compliance review.
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity } from "../../activity/record";
import type { AdminEnv } from "./access";

// A transition is legal only if it appears here. Self-transitions, skipping ahead, and moving out of
// a terminal state (`delivered`, `rejected`) are all rejected by omission, not a separate check.
// `on_hold` is a side-track an order can be parked on from any non-terminal state and resumed from —
// not a stage in the normal flow — so it both accepts from, and returns to, every one of them.
const ALLOWED_TRANSITIONS = {
  placed: ["confirmed", "on_hold", "rejected"],
  confirmed: ["packed", "on_hold", "rejected"],
  packed: ["shipped", "on_hold"],
  shipped: ["delivered", "on_hold"],
  on_hold: ["confirmed", "packed", "shipped", "rejected"],
  delivered: [],
  rejected: [],
} as const satisfies Record<string, readonly string[]>;

type OrderStatus = keyof typeof ALLOWED_TRANSITIONS;
const ORDER_STATUSES = Object.keys(ALLOWED_TRANSITIONS) as [OrderStatus, ...OrderStatus[]];

const statusUpdateInput = z.strictObject({
  status: z.enum(ORDER_STATUSES),
  note: z.string().trim().max(2000).nullable().optional(),
});

// All three travel together: the form that edits tracking shows courier/reference/url as one unit,
// and clearing one without touching the others is not a case this store needs to support.
const trackingUpdateInput = z.strictObject({
  courier: z.string().trim().min(1).max(200).nullable(),
  reference: z.string().trim().min(1).max(200).nullable(),
  url: z.url().max(2000).nullable(),
});

// Free text, not a fixed enum — see docs/PLAN.md's open-source generalization checklist. The UI
// offers presets (invoice / eway_bill / transport_receipt); a self-hoster outside India may need
// none of those, or a different one entirely.
const documentTypeInput = z.string().trim().min(1).max(50);

const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;

// Shared by the standalone "create an order for a customer" endpoint below and by negotiation
// approval (`modules/admin/negotiations.ts`) — both end up calling `createAdminOrder` with a
// customer id and admin-decided line prices.
const adminOrderItemInput = z.strictObject({
  productId: z.string().trim().min(1).max(64),
  quantity: z.int().positive().max(10_000),
  rateCents: z.int().nonnegative(),
});

const adminOrderInput = z.strictObject({
  customerId: z.string().trim().min(1).max(64),
  items: z.array(adminOrderItemInput).min(1).max(200),
  notes: z.string().trim().max(2000).nullable().optional(),
});

export interface AdminOrderItemInput { productId: string; quantity: number; rateCents: number }

/**
 * Admin-side order creation — always `payment_mode = 'credit'`, never online. Online payment only
 * ever starts from the customer's own checkout (`modules/orders/routes.ts`); this is the one place
 * an admin-entered, negotiated, or phone-order price reaches a real order, with full control over
 * each line's rate (no tier/base-rate lookup here, unlike checkout).
 */
export async function createAdminOrder(
  db: D1Database,
  input: { customerId: string; items: AdminOrderItemInput[]; notes?: string | null },
  adminId: string,
): Promise<string> {
  const customer = await db.prepare("SELECT id FROM customers WHERE id = ?").bind(input.customerId).first();
  if (!customer) throw new HTTPException(404, { message: "Customer not found" });

  const productIds = [...new Set(input.items.map((item) => item.productId))];
  const { results: products } = await db.prepare(
    `SELECT id FROM products WHERE id IN (${productIds.map(() => "?").join(",")})`,
  ).bind(...productIds).all<{ id: string }>();
  const validIds = new Set(products.map((row) => row.id));
  const missing = productIds.find((id) => !validIds.has(id));
  if (missing) throw new HTTPException(400, { message: `Product ${missing} does not exist` });

  const totalCents = input.items.reduce((sum, item) => sum + item.rateCents * item.quantity, 0);
  const orderId = `order_${crypto.randomUUID()}`;
  await db.batch([
    db.prepare(
      "INSERT INTO orders (id, customer_id, payment_mode, payment_status, total_cents, created_by, notes) VALUES (?, ?, 'credit', 'credit', ?, 'admin', ?)",
    ).bind(orderId, input.customerId, totalCents, input.notes ?? null),
    ...input.items.map((item) => db.prepare(
      "INSERT INTO order_items (id, order_id, product_id, quantity, rate_cents) VALUES (?, ?, ?, ?, ?)",
    ).bind(`item_${crypto.randomUUID()}`, orderId, item.productId, item.quantity, item.rateCents)),
  ]);
  await recordActivity(db, {
    actor: { type: "admin", id: adminId }, channel: "admin", category: "order", action: "order_created_admin",
    target: { type: "order", id: orderId, label: `${input.items.length} item(s)` },
  });
  return orderId;
}

interface OrderRow {
  id: string;
  customer_id: string;
  status: string;
  payment_mode: string;
  payment_status: string;
  total_cents: number;
  notes: string | null;
  tracking_courier: string | null;
  tracking_reference: string | null;
  tracking_url: string | null;
  created_at: number;
}

async function requireOrder(db: D1Database, id: string): Promise<OrderRow> {
  const row = await db.prepare(
    `SELECT id, customer_id, status, payment_mode, payment_status, total_cents, notes,
            tracking_courier, tracking_reference, tracking_url, created_at
     FROM orders WHERE id = ?`,
  ).bind(id).first<OrderRow>();
  if (!row) throw new HTTPException(404, { message: "Order not found" });
  return row;
}

export const ordersRouter = new Hono<AdminEnv>();

// A phone order, a counter sale, or an approved price negotiation (see modules/admin/negotiations.ts,
// which calls createAdminOrder directly instead of this route) — any order the admin places on a
// customer's behalf, always on credit.
ordersRouter.post("/", async (c) => {
  const input = adminOrderInput.parse(await c.req.json());
  const orderId = await createAdminOrder(c.env.DB, input, c.get("adminId"));
  return c.json({ order: await requireOrder(c.env.DB, orderId) }, 201);
});

ordersRouter.get("/", async (c) => {
  const status = c.req.query("status");
  const customerId = c.req.query("customerId");
  const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "", 10) || 50, 1), 200);

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (status) { conditions.push("o.status = ?"); params.push(status); }
  if (customerId) { conditions.push("o.customer_id = ?"); params.push(customerId); }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.customer_id, c.name AS customer_name, o.status, o.payment_mode, o.payment_status,
            o.total_cents, o.created_at
     FROM orders o JOIN customers c ON c.id = o.customer_id
     ${where}
     ORDER BY o.created_at DESC
     LIMIT ?`,
  ).bind(...params, limit).all();
  return c.json({ orders: results });
});

ordersRouter.get("/:id", async (c) => {
  const id = c.req.param("id");
  const order = await requireOrder(c.env.DB, id);

  const [customer, items, history, documents, payments] = await Promise.all([
    c.env.DB.prepare("SELECT id, name, phone, email, gstin FROM customers WHERE id = ?").bind(order.customer_id).first(),
    c.env.DB.prepare(
      `SELECT oi.product_id, p.name, oi.quantity, oi.rate_cents
       FROM order_items oi JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = ?`,
    ).bind(id).all(),
    c.env.DB.prepare(
      "SELECT id, status, note, changed_by, created_at FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC",
    ).bind(id).all(),
    c.env.DB.prepare(
      "SELECT id, type, uploaded_by, created_at FROM order_documents WHERE order_id = ? ORDER BY created_at DESC",
    ).bind(id).all(),
    c.env.DB.prepare(
      "SELECT id, provider, provider_ref, status, amount_cents, refunded_amount_cents, created_at FROM payments WHERE order_id = ? ORDER BY created_at DESC",
    ).bind(id).all(),
  ]);

  return c.json({
    order, customer, items: items.results, history: history.results,
    documents: documents.results, payments: payments.results,
  });
});

ordersRouter.patch("/:id/status", async (c) => {
  const id = c.req.param("id");
  const order = await requireOrder(c.env.DB, id);
  const input = statusUpdateInput.parse(await c.req.json());

  const allowed: readonly string[] = ALLOWED_TRANSITIONS[order.status as OrderStatus] ?? [];
  if (!allowed.includes(input.status)) {
    throw new HTTPException(409, { message: `Cannot move an order from '${order.status}' to '${input.status}'` });
  }

  const adminId = c.get("adminId");
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?").bind(input.status, id),
    c.env.DB.prepare(
      "INSERT INTO order_status_history (id, order_id, status, note, changed_by) VALUES (?, ?, ?, ?, ?)",
    ).bind(`hist_${crypto.randomUUID()}`, id, input.status, input.note ?? null, adminId),
  ]);
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: adminId }, channel: "admin", category: "order", action: `order_${input.status}`,
    target: { type: "order", id, label: input.status },
  });

  return c.json({ order: await requireOrder(c.env.DB, id) });
});

ordersRouter.patch("/:id/tracking", async (c) => {
  const id = c.req.param("id");
  await requireOrder(c.env.DB, id);
  const input = trackingUpdateInput.parse(await c.req.json());

  await c.env.DB.prepare(
    "UPDATE orders SET tracking_courier = ?, tracking_reference = ?, tracking_url = ? WHERE id = ?",
  ).bind(input.courier, input.reference, input.url, id).run();

  const adminId = c.get("adminId");
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: adminId }, channel: "admin", category: "order", action: "tracking_updated",
    target: { type: "order", id, label: input.reference ?? undefined },
  });

  return c.json({ order: await requireOrder(c.env.DB, id) });
});

ordersRouter.post("/:id/documents", bodyLimit({ maxSize: MAX_DOCUMENT_BYTES }), async (c) => {
  const id = c.req.param("id");
  await requireOrder(c.env.DB, id);

  const body = await c.req.parseBody();
  const parsedType = documentTypeInput.safeParse(body.type);
  if (!parsedType.success) throw new HTTPException(400, { message: "A document type is required" });
  const file = body.file;
  if (!(file instanceof File) || file.size === 0) throw new HTTPException(400, { message: "A file is required" });

  const docId = `doc_${crypto.randomUUID()}`;
  const r2Key = `orders/${id}/${docId}`;
  await c.env.DOCS.put(r2Key, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type || "application/octet-stream" },
    customMetadata: { filename: file.name },
  });

  const adminId = c.get("adminId");
  await c.env.DB.prepare(
    "INSERT INTO order_documents (id, order_id, type, r2_key, uploaded_by) VALUES (?, ?, ?, ?, ?)",
  ).bind(docId, id, parsedType.data, r2Key, adminId).run();
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: adminId }, channel: "admin", category: "order", action: "document_uploaded",
    target: { type: "order", id, label: parsedType.data },
  });

  return c.json({ document: { id: docId, orderId: id, type: parsedType.data, uploadedBy: adminId } }, 201);
});

ordersRouter.get("/:id/documents/:docId", async (c) => {
  const id = c.req.param("id");
  await requireOrder(c.env.DB, id);
  const doc = await c.env.DB.prepare(
    "SELECT r2_key, type FROM order_documents WHERE id = ? AND order_id = ?",
  ).bind(c.req.param("docId"), id).first<{ r2_key: string; type: string }>();
  if (!doc) throw new HTTPException(404, { message: "Document not found" });

  const object = await c.env.DOCS.get(doc.r2_key);
  if (!object) throw new HTTPException(404, { message: "Document not found" });

  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "Content-Disposition": `attachment; filename="${object.customMetadata?.filename ?? doc.type}"`,
    },
  });
});

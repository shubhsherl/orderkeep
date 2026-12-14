// Mounted at /api/orders. Checkout and order history for the signed-in customer — online payment
// only; a credit/on-account order can only ever be created from the admin side (see docs/PLAN.md),
// never offered here. Prices are always recomputed server-side from the customer's own tier, never
// trusted from the request body.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity } from "../../activity/record";
import { onError } from "../../http/errors";
import { createRazorpayProvider, RazorpayError } from "../../payments/razorpay";
import { razorpayConfig, loadSettings } from "../../settings/service";
import { requireCustomer, type AuthEnv } from "../auth/session";
import { priceForCustomer } from "./pricing";

const checkoutInput = z.strictObject({
  // Client-generated (e.g. a UUID), unique per checkout attempt: a retried request with the same key
  // returns the order that attempt already created instead of placing a second one.
  idempotencyKey: z.string().trim().min(8).max(128),
  items: z.array(z.strictObject({
    productId: z.string().trim().min(1).max(64),
    quantity: z.int().positive().max(10_000),
  })).min(1).max(200),
  notes: z.string().trim().max(2000).nullable().optional(),
});

interface OrderSummaryRow {
  id: string;
  status: string;
  payment_mode: string;
  payment_status: string;
  total_cents: number;
  notes: string | null;
  created_at: number;
}

async function loadOrderSummary(db: D1Database, id: string): Promise<OrderSummaryRow | null> {
  return db.prepare(
    "SELECT id, status, payment_mode, payment_status, total_cents, notes, created_at FROM orders WHERE id = ?",
  ).bind(id).first<OrderSummaryRow>();
}

export const ordersRouter = new Hono<AuthEnv>();
ordersRouter.onError(onError);
ordersRouter.use("*", requireCustomer);

ordersRouter.get("/", async (c) => {
  const customerId = c.get("customerSession").customer.id;
  const { results } = await c.env.DB.prepare(
    "SELECT id, status, payment_mode, payment_status, total_cents, created_at FROM orders WHERE customer_id = ? ORDER BY created_at DESC",
  ).bind(customerId).all();
  return c.json({ orders: results });
});

// 404, not 403, for another customer's order — existence of an order id a distributor doesn't hold is
// not information this endpoint reveals.
ordersRouter.get("/:id", async (c) => {
  const customerId = c.get("customerSession").customer.id;
  const id = c.req.param("id");
  const order = await c.env.DB.prepare(
    "SELECT id, status, payment_mode, payment_status, total_cents, notes, created_at FROM orders WHERE id = ? AND customer_id = ?",
  ).bind(id, customerId).first<OrderSummaryRow>();
  if (!order) throw new HTTPException(404, { message: "Order not found" });

  const [{ results: items }, { results: history }] = await Promise.all([
    c.env.DB.prepare(
      `SELECT oi.product_id, p.name, oi.quantity, oi.rate_cents
       FROM order_items oi JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = ?`,
    ).bind(id).all(),
    c.env.DB.prepare(
      "SELECT status, note, created_at FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC",
    ).bind(id).all(),
  ]);
  return c.json({ order, items, history });
});

ordersRouter.post("/", async (c) => {
  const customer = c.get("customerSession").customer;
  const input = checkoutInput.parse(await c.req.json());

  const existing = await c.env.DB.prepare(
    "SELECT id, customer_id FROM orders WHERE idempotency_key = ?",
  ).bind(input.idempotencyKey).first<{ id: string; customer_id: string }>();
  if (existing) {
    if (existing.customer_id !== customer.id) throw new HTTPException(409, { message: "That idempotency key was already used" });
    return c.json({ order: await loadOrderSummary(c.env.DB, existing.id) });
  }

  const productIds = [...new Set(input.items.map((item) => item.productId))];
  const prices = await priceForCustomer(c.env.DB, customer.id, productIds);
  const lines = input.items.map((item) => {
    const price = prices.get(item.productId);
    if (!price || !price.isActive) throw new HTTPException(400, { message: `Product ${item.productId} is not available` });
    return { productId: item.productId, quantity: item.quantity, rateCents: price.rateCents };
  });
  const totalCents = lines.reduce((sum, line) => sum + line.rateCents * line.quantity, 0);

  const payment = razorpayConfig(c.env, await loadSettings(c.env));
  if (!payment) throw new HTTPException(503, { message: "Online payment is not configured for this store yet" });

  const orderId = `order_${crypto.randomUUID()}`;
  let checkoutOrder;
  try {
    checkoutOrder = await createRazorpayProvider(payment).createOrder({ amountCents: totalCents, receipt: orderId });
  } catch (error) {
    console.error(error instanceof RazorpayError ? `Razorpay ${error.status}: ${error.message}` : error);
    throw new HTTPException(502, { message: "Could not start checkout with the payment provider; try again" });
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO orders (id, customer_id, payment_mode, total_cents, created_by, notes, idempotency_key) VALUES (?, ?, 'online', ?, 'customer', ?, ?)",
    ).bind(orderId, customer.id, totalCents, input.notes ?? null, input.idempotencyKey),
    ...lines.map((line) => c.env.DB.prepare(
      "INSERT INTO order_items (id, order_id, product_id, quantity, rate_cents) VALUES (?, ?, ?, ?, ?)",
    ).bind(`item_${crypto.randomUUID()}`, orderId, line.productId, line.quantity, line.rateCents)),
    c.env.DB.prepare(
      "INSERT INTO payments (id, order_id, provider, provider_ref, amount_cents) VALUES (?, ?, 'razorpay', ?, ?)",
    ).bind(`pay_${crypto.randomUUID()}`, orderId, checkoutOrder.providerRef, totalCents),
  ]);
  await recordActivity(c.env.DB, {
    actor: { type: "customer", id: customer.id, name: customer.name }, channel: "storefront", category: "order", action: "placed",
    target: { type: "order", id: orderId, label: `${lines.length} item(s)` },
  });

  return c.json({ order: await loadOrderSummary(c.env.DB, orderId), checkout: checkoutOrder.checkout }, 201);
});

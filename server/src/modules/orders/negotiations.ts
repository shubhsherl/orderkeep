// Mounted at /api/negotiations. A customer-submitted "I'd like these items, at a different rate" ask
// — no price attached from this side; submitting one here never creates an order by itself. The admin
// resolves it into a real, credit-mode order at whatever rate they agree on (see
// `modules/admin/negotiations.ts`), or rejects it. `items_json` holds exactly what the comment in
// migrations/0001_init.sql documents: an array of `{productId, quantity, note}`, nothing else.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity } from "../../activity/record";
import { onError } from "../../http/errors";
import { requireCustomer, type AuthEnv } from "../auth/session";

const negotiationInput = z.strictObject({
  items: z.array(z.strictObject({
    productId: z.string().trim().min(1).max(64),
    quantity: z.int().positive().max(10_000),
    note: z.string().trim().max(500).nullable().optional(),
  })).min(1).max(200),
});

export interface NegotiationItem { productId: string; quantity: number; note: string | null }

/** Each item's current product name, looked up fresh rather than snapshotted — a renamed product
 *  should show its new name on an old, still-pending request; the id is what's actually binding. */
export async function enrichNegotiationItems(
  db: D1Database,
  items: NegotiationItem[],
): Promise<Array<NegotiationItem & { name: string | null }>> {
  if (items.length === 0) return [];
  const ids = [...new Set(items.map((item) => item.productId))];
  const { results } = await db.prepare(
    `SELECT id, name FROM products WHERE id IN (${ids.map(() => "?").join(",")})`,
  ).bind(...ids).all<{ id: string; name: string }>();
  const names = new Map(results.map((row) => [row.id, row.name]));
  return items.map((item) => ({ ...item, name: names.get(item.productId) ?? null }));
}

interface NegotiationRow {
  id: string;
  items_json: string;
  status: string;
  resulting_order_id: string | null;
  created_at: number;
}

export const negotiationsRouter = new Hono<AuthEnv>();
negotiationsRouter.onError(onError);
negotiationsRouter.use("*", requireCustomer);

negotiationsRouter.get("/", async (c) => {
  const customerId = c.get("customerSession").customer.id;
  const { results } = await c.env.DB.prepare(
    "SELECT id, items_json, status, resulting_order_id, created_at FROM price_negotiation_requests WHERE customer_id = ? ORDER BY created_at DESC",
  ).bind(customerId).all<NegotiationRow>();

  const negotiations = await Promise.all(results.map(async (row) => ({
    id: row.id, status: row.status, resultingOrderId: row.resulting_order_id, createdAt: row.created_at,
    items: await enrichNegotiationItems(c.env.DB, JSON.parse(row.items_json) as NegotiationItem[]),
  })));
  return c.json({ negotiations });
});

// 404, not 403, for another customer's request — same reasoning as order lookups in
// modules/orders/routes.ts.
negotiationsRouter.get("/:id", async (c) => {
  const customerId = c.get("customerSession").customer.id;
  const row = await c.env.DB.prepare(
    "SELECT id, items_json, status, resulting_order_id, created_at FROM price_negotiation_requests WHERE id = ? AND customer_id = ?",
  ).bind(c.req.param("id"), customerId).first<NegotiationRow>();
  if (!row) throw new HTTPException(404, { message: "Negotiation request not found" });

  return c.json({
    negotiation: {
      id: row.id, status: row.status, resultingOrderId: row.resulting_order_id, createdAt: row.created_at,
      items: await enrichNegotiationItems(c.env.DB, JSON.parse(row.items_json) as NegotiationItem[]),
    },
  });
});

negotiationsRouter.post("/", async (c) => {
  const customer = c.get("customerSession").customer;
  const input = negotiationInput.parse(await c.req.json());

  const productIds = [...new Set(input.items.map((item) => item.productId))];
  const { results: activeProducts } = await c.env.DB.prepare(
    `SELECT id FROM products WHERE is_active = 1 AND id IN (${productIds.map(() => "?").join(",")})`,
  ).bind(...productIds).all<{ id: string }>();
  const activeIds = new Set(activeProducts.map((row) => row.id));
  const missing = productIds.find((id) => !activeIds.has(id));
  if (missing) throw new HTTPException(400, { message: `Product ${missing} is not available` });

  const items: NegotiationItem[] = input.items.map((item) => ({
    productId: item.productId, quantity: item.quantity, note: item.note ?? null,
  }));
  const id = `negotiation_${crypto.randomUUID()}`;
  await c.env.DB.prepare(
    "INSERT INTO price_negotiation_requests (id, customer_id, items_json) VALUES (?, ?, ?)",
  ).bind(id, customer.id, JSON.stringify(items)).run();
  await recordActivity(c.env.DB, {
    actor: { type: "customer", id: customer.id, name: customer.name }, channel: "storefront", category: "negotiation", action: "requested",
    target: { type: "negotiation", id, label: `${items.length} item(s)` },
  });

  return c.json({
    negotiation: { id, status: "pending", resultingOrderId: null, items: await enrichNegotiationItems(c.env.DB, items) },
  }, 201);
});

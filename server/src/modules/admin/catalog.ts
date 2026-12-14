// Mounted at /admin/api/price-tiers and /admin/api/products. Price tiers and the catalog, plus each
// tier's per-product rate override — the only two tables a distributor's price (`/api/products`, see
// `modules/api/router.ts`) is ever computed from. Nothing here hard-deletes a product: a discontinued
// SKU is `is_active = 0`, keeping existing orders' `order_items` rows pointing at a real product.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity } from "../../activity/record";
import type { AdminEnv } from "./access";

const tierInput = z.strictObject({ name: z.string().trim().min(1).max(200) });

const productCreateInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  combination: z.string().trim().max(500).nullable().optional(),
  packing: z.string().trim().max(100).nullable().optional(),
  mrpCents: z.int().nonnegative().nullable().optional(),
  baseRateCents: z.int().nonnegative(),
  isActive: z.boolean().optional(),
});

const productUpdateInput = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  combination: z.string().trim().max(500).nullable().optional(),
  packing: z.string().trim().max(100).nullable().optional(),
  mrpCents: z.int().nonnegative().nullable().optional(),
  baseRateCents: z.int().nonnegative().optional(),
  isActive: z.boolean().optional(),
});

const tierRateInput = z.strictObject({ rateCents: z.int().nonnegative() });

interface ProductRow {
  id: string;
  name: string;
  combination: string | null;
  packing: string | null;
  mrp_cents: number | null;
  base_rate_cents: number;
  is_active: number;
  created_at: number;
}

async function requireProductRow(db: D1Database, id: string): Promise<ProductRow> {
  const row = await db.prepare(
    "SELECT id, name, combination, packing, mrp_cents, base_rate_cents, is_active, created_at FROM products WHERE id = ?",
  ).bind(id).first<ProductRow>();
  if (!row) throw new HTTPException(404, { message: "Product not found" });
  return row;
}

async function requireTierExists(db: D1Database, id: string): Promise<void> {
  const row = await db.prepare("SELECT 1 FROM price_tiers WHERE id = ?").bind(id).first();
  if (!row) throw new HTTPException(404, { message: "Price tier not found" });
}

export const priceTiersRouter = new Hono<AdminEnv>();

priceTiersRouter.get("/", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, name, created_at FROM price_tiers ORDER BY name").all();
  return c.json({ priceTiers: results });
});

priceTiersRouter.post("/", async (c) => {
  const input = tierInput.parse(await c.req.json());
  const id = `tier_${crypto.randomUUID()}`;
  await c.env.DB.prepare("INSERT INTO price_tiers (id, name) VALUES (?, ?)").bind(id, input.name).run();
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "catalog", action: "price_tier_created",
    target: { type: "price_tier", id, label: input.name },
  });
  return c.json({ priceTier: { id, name: input.name } }, 201);
});

priceTiersRouter.patch("/:id", async (c) => {
  const id = c.req.param("id");
  await requireTierExists(c.env.DB, id);
  const input = tierInput.parse(await c.req.json());
  await c.env.DB.prepare("UPDATE price_tiers SET name = ? WHERE id = ?").bind(input.name, id).run();
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "catalog", action: "price_tier_updated",
    target: { type: "price_tier", id, label: input.name },
  });
  return c.json({ priceTier: { id, name: input.name } });
});

// Every product's rate override for this tier, joined so the admin can see the catalog the way a
// distributor on this tier would see it (base rate where no override exists).
priceTiersRouter.get("/:id/rates", async (c) => {
  const id = c.req.param("id");
  await requireTierExists(c.env.DB, id);
  const { results } = await c.env.DB.prepare(
    `SELECT p.id AS product_id, p.name, p.base_rate_cents, ptp.rate_cents AS override_rate_cents
     FROM products p
     LEFT JOIN price_tier_products ptp ON ptp.price_tier_id = ?1 AND ptp.product_id = p.id
     WHERE p.is_active = 1
     ORDER BY p.name`,
  ).bind(id).all();
  return c.json({ rates: results });
});

export const productsRouter = new Hono<AdminEnv>();

productsRouter.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, combination, packing, mrp_cents, base_rate_cents, is_active, created_at FROM products ORDER BY name",
  ).all();
  return c.json({ products: results });
});

productsRouter.post("/", async (c) => {
  const input = productCreateInput.parse(await c.req.json());
  const id = `product_${crypto.randomUUID()}`;
  await c.env.DB.prepare(
    "INSERT INTO products (id, name, combination, packing, mrp_cents, base_rate_cents, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    id, input.name, input.combination ?? null, input.packing ?? null, input.mrpCents ?? null,
    input.baseRateCents, input.isActive === false ? 0 : 1,
  ).run();
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "catalog", action: "product_created",
    target: { type: "product", id, label: input.name },
  });
  return c.json({ product: await requireProductRow(c.env.DB, id) }, 201);
});

productsRouter.get("/:id", async (c) => c.json({ product: await requireProductRow(c.env.DB, c.req.param("id")) }));

productsRouter.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const current = await requireProductRow(c.env.DB, id);
  const input = productUpdateInput.parse(await c.req.json());

  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  if (input.name !== undefined) { sets.push("name = ?"); values.push(input.name); }
  if (input.combination !== undefined) { sets.push("combination = ?"); values.push(input.combination); }
  if (input.packing !== undefined) { sets.push("packing = ?"); values.push(input.packing); }
  if (input.mrpCents !== undefined) { sets.push("mrp_cents = ?"); values.push(input.mrpCents); }
  if (input.baseRateCents !== undefined) { sets.push("base_rate_cents = ?"); values.push(input.baseRateCents); }
  if (input.isActive !== undefined) { sets.push("is_active = ?"); values.push(input.isActive ? 1 : 0); }
  if (sets.length === 0) throw new HTTPException(400, { message: "Nothing to update" });

  await c.env.DB.prepare(`UPDATE products SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "catalog", action: "product_updated",
    target: { type: "product", id, label: current.name },
  });
  return c.json({ product: await requireProductRow(c.env.DB, id) });
});

// Upsert: setting a tier's rate for a product the first time creates the override row, setting it
// again just moves the number. The base rate (used when no row exists) is only ever touched via the
// product's own PATCH, never implicitly from here.
productsRouter.put("/:id/price-tiers/:tierId", async (c) => {
  const id = c.req.param("id");
  const tierId = c.req.param("tierId");
  const product = await requireProductRow(c.env.DB, id);
  await requireTierExists(c.env.DB, tierId);
  const input = tierRateInput.parse(await c.req.json());

  await c.env.DB.prepare(
    `INSERT INTO price_tier_products (price_tier_id, product_id, rate_cents) VALUES (?, ?, ?)
     ON CONFLICT (price_tier_id, product_id) DO UPDATE SET rate_cents = excluded.rate_cents`,
  ).bind(tierId, id, input.rateCents).run();
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "catalog", action: "price_tier_rate_set",
    target: { type: "product", id, label: product.name }, details: { priceTierId: tierId, rateCents: input.rateCents },
  });
  return c.json({ priceTierId: tierId, productId: id, rateCents: input.rateCents });
});

// Removes the override — the tier falls back to the product's base rate, it does not zero the price.
productsRouter.delete("/:id/price-tiers/:tierId", async (c) => {
  const id = c.req.param("id");
  const tierId = c.req.param("tierId");
  const product = await requireProductRow(c.env.DB, id);
  const result = await c.env.DB.prepare(
    "DELETE FROM price_tier_products WHERE price_tier_id = ? AND product_id = ?",
  ).bind(tierId, id).run();
  if (result.meta.changes === 0) throw new HTTPException(404, { message: "No rate override for that tier" });
  await recordActivity(c.env.DB, {
    actor: { type: "admin", id: c.get("adminId") }, channel: "admin", category: "catalog", action: "price_tier_rate_cleared",
    target: { type: "product", id, label: product.name }, details: { priceTierId: tierId },
  });
  return c.json({ cleared: true });
});

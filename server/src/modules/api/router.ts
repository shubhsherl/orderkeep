import { Hono } from "hono";
import type { Bindings } from "../../types";

export const apiRouter = new Hono<{ Bindings: Bindings }>();

// Public catalog browse. Rate-tier pricing applies once customer auth lands
// (Phase 2); for now this returns base rates only.
apiRouter.get("/products", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, combination, packing, mrp_cents, base_rate_cents FROM products WHERE is_active = 1 ORDER BY name",
  ).all();
  return c.json({ products: results });
});

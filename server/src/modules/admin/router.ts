import { Hono } from "hono";
import type { Bindings } from "../../types";

export const adminRouter = new Hono<{ Bindings: Bindings }>();

// TODO(phase 1): mount Cloudflare Access JWT verification middleware here
// before any /admin/api/* route, same pattern as linekeep's Access check.

adminRouter.get("/customers", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, phone, email, status, price_tier_id FROM customers ORDER BY created_at DESC",
  ).all();
  return c.json({ customers: results });
});

import { Hono } from "hono";

import { requireAdminAccess, type AdminEnv } from "./access";

export const adminRouter = new Hono<AdminEnv>();

adminRouter.use("*", requireAdminAccess);

adminRouter.get("/customers", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, phone, email, status, price_tier_id FROM customers ORDER BY created_at DESC",
  ).all();
  return c.json({ customers: results });
});

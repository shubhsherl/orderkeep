import { Hono } from "hono";
import type { Bindings } from "./types";
import { apiRouter } from "./modules/api/router";
import { adminRouter } from "./modules/admin/router";
import { createLocalAdminLoginRoutes } from "./modules/admin/access";
import { createAuthRoutes } from "./modules/auth/routes";

const app = new Hono<{ Bindings: Bindings }>();

app.get("/health", async (c) => {
  const db = await c.env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
  return c.json({
    ok: db?.ok === 1,
    environment: c.env.ENVIRONMENT,
    bindings: { db: Boolean(c.env.DB), docs: Boolean(c.env.DOCS) },
  });
});

app.route("/api", apiRouter);
app.route("/api/auth", createAuthRoutes());
app.route("/admin/api", adminRouter);
app.route("/", createLocalAdminLoginRoutes());

export default app;

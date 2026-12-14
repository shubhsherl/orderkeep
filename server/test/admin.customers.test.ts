import { applyD1Migrations, reset } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminRouter } from "../src/modules/admin/router";
import { insertCustomer } from "./fixtures";

// `requireAdminAccess` stands in Cloudflare Access aside in local development
// only (see access.test.ts for that middleware's own coverage). The loopback
// `exports.default.fetch` stub can't take a custom env (it calls back into
// the Worker's own bound env), so authenticated requests call `adminRouter`
// directly with ENVIRONMENT overridden to "development", the same way a
// local `wrangler dev` admin caller would authenticate.
const LOCAL_ADMIN_SECRET = "test-local-admin-secret-32-bytes-minimum";
const adminEnv = { ...env, ENVIRONMENT: "development", LOCAL_ADMIN_SECRET };
const adminRequest = (path: string) =>
  adminRouter.fetch(
    new Request(`https://localhost${path}`, { headers: { Authorization: `Bearer ${LOCAL_ADMIN_SECRET}` } }),
    adminEnv,
  );

describe("GET /admin/api/customers", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  it("rejects an unauthenticated request", async () => {
    const response = await exports.default.fetch("https://example.com/admin/api/customers");
    expect(response.status).toBe(401);
  });

  it("lists customers newest-first", async () => {
    // D1's `unixepoch()` default has one-second resolution, so set
    // `created_at` explicitly rather than relying on insert order timing.
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO customers (id, name, status, created_at) VALUES (?, ?, 'active', ?)",
      ).bind("c-older", "Older Distributor", 1000),
      env.DB.prepare(
        "INSERT INTO customers (id, name, status, created_at) VALUES (?, ?, 'active', ?)",
      ).bind("c-newer", "Newer Distributor", 2000),
    ]);

    const response = await adminRequest("/customers");
    expect(response.status).toBe(200);

    const body = await response.json<{ customers: Array<{ id: string }> }>();
    expect(body.customers.map((c) => c.id)).toEqual(["c-newer", "c-older"]);
  });

  it("includes invited customers alongside active ones", async () => {
    await insertCustomer(env.DB, { id: "c-invited", status: "invited" });

    const response = await adminRequest("/customers");
    const body = await response.json<{ customers: Array<{ id: string; status: string }> }>();

    expect(body.customers).toEqual([
      expect.objectContaining({ id: "c-invited", status: "invited" }),
    ]);
  });
});

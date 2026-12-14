import { applyD1Migrations, reset } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertCustomer } from "./fixtures";

describe("GET /admin/api/customers", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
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

    const response = await exports.default.fetch("https://example.com/admin/api/customers");
    expect(response.status).toBe(200);

    const body = await response.json<{ customers: Array<{ id: string }> }>();
    expect(body.customers.map((c) => c.id)).toEqual(["c-newer", "c-older"]);
  });

  it("includes invited customers alongside active ones", async () => {
    await insertCustomer(env.DB, { id: "c-invited", status: "invited" });

    const response = await exports.default.fetch("https://example.com/admin/api/customers");
    const body = await response.json<{ customers: Array<{ id: string; status: string }> }>();

    expect(body.customers).toEqual([
      expect.objectContaining({ id: "c-invited", status: "invited" }),
    ]);
  });
});

import { applyD1Migrations, reset } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertProduct } from "./fixtures";

// Each test needs an independent product set, so this file opts out of the
// default "shared storage within a file" behavior: reset + reapply
// migrations around every test.
describe("GET /api/products", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  it("lists active products ordered by name", async () => {
    await insertProduct(env.DB, { id: "p-zeta", name: "Zeta Syrup", baseRateCents: 500 });
    await insertProduct(env.DB, { id: "p-alpha", name: "Alpha Tablet", baseRateCents: 250 });

    const response = await exports.default.fetch("https://example.com/api/products");
    expect(response.status).toBe(200);

    const body = await response.json<{ products: Array<{ id: string; name: string }> }>();
    expect(body.products.map((p) => p.id)).toEqual(["p-alpha", "p-zeta"]);
  });

  it("excludes inactive products", async () => {
    await insertProduct(env.DB, { id: "p-active", name: "Active Product", isActive: 1 });
    await insertProduct(env.DB, { id: "p-inactive", name: "Discontinued Product", isActive: 0 });

    const response = await exports.default.fetch("https://example.com/api/products");
    const body = await response.json<{ products: Array<{ id: string }> }>();

    expect(body.products.map((p) => p.id)).toEqual(["p-active"]);
  });

  it("returns an empty catalog without erroring", async () => {
    const response = await exports.default.fetch("https://example.com/api/products");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ products: [] });
  });
});

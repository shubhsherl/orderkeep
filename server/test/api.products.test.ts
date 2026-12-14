import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { apiRouter } from "../src/modules/api/router";
import { createAuthRepository } from "../src/modules/auth/repository";
import { SESSION_COOKIE } from "../src/modules/auth/session";
import type { Bindings } from "../src/types";
import { insertCustomer, insertPriceTier, insertProduct } from "./fixtures";

const SECRET = "test-token-hash-secret-at-least-32-bytes!!";

function testEnv(): Bindings {
  return { ...env, TOKEN_HASH_SECRET: SECRET };
}

async function sessionCookieFor(customerId: string): Promise<string> {
  const session = await createAuthRepository(env.DB, SECRET).createSession(customerId);
  return `${SESSION_COOKIE}=${session.token}`;
}

function get(cookie: string) {
  return apiRouter.fetch(new Request("https://localhost/products", { headers: { Cookie: cookie } }), testEnv());
}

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

  it("refuses an unauthenticated request — there is no public catalog", async () => {
    const response = await apiRouter.fetch(new Request("https://localhost/products"), testEnv());
    expect(response.status).toBe(401);
  });

  it("lists active products ordered by name, at the signed-in customer's own rate", async () => {
    await insertProduct(env.DB, { id: "p-zeta", name: "Zeta Syrup", baseRateCents: 500 });
    await insertProduct(env.DB, { id: "p-alpha", name: "Alpha Tablet", baseRateCents: 250 });
    const customerId = await insertCustomer(env.DB);
    const cookie = await sessionCookieFor(customerId);

    const response = await get(cookie);
    expect(response.status).toBe(200);
    const body = await response.json<{ products: Array<{ id: string; name: string; rate_cents: number }> }>();
    expect(body.products.map((p) => p.id)).toEqual(["p-alpha", "p-zeta"]);
  });

  it("excludes inactive products", async () => {
    await insertProduct(env.DB, { id: "p-active", name: "Active Product", isActive: 1 });
    await insertProduct(env.DB, { id: "p-inactive", name: "Discontinued Product", isActive: 0 });
    const cookie = await sessionCookieFor(await insertCustomer(env.DB));

    const body = await (await get(cookie)).json<{ products: Array<{ id: string }> }>();
    expect(body.products.map((p) => p.id)).toEqual(["p-active"]);
  });

  it("returns an empty catalog without erroring", async () => {
    const cookie = await sessionCookieFor(await insertCustomer(env.DB));
    const response = await get(cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ products: [] });
  });

  it("charges a customer their price tier's override rate, not the base rate", async () => {
    const tierId = await insertPriceTier(env.DB, { name: "Tier A" });
    const productId = await insertProduct(env.DB, { name: "Tablet", baseRateCents: 1000 });
    await env.DB.prepare("INSERT INTO price_tier_products (price_tier_id, product_id, rate_cents) VALUES (?, ?, ?)")
      .bind(tierId, productId, 800).run();
    const customerId = await insertCustomer(env.DB, { priceTierId: tierId });
    const cookie = await sessionCookieFor(customerId);

    const body = await (await get(cookie)).json<{ products: Array<{ id: string; rate_cents: number }> }>();
    expect(body.products).toEqual([expect.objectContaining({ id: productId, rate_cents: 800 })]);
  });

  it("falls back to the base rate for a product with no override in the customer's tier", async () => {
    const tierId = await insertPriceTier(env.DB);
    const productId = await insertProduct(env.DB, { baseRateCents: 1000 });
    const customerId = await insertCustomer(env.DB, { priceTierId: tierId });
    const cookie = await sessionCookieFor(customerId);

    const body = await (await get(cookie)).json<{ products: Array<{ id: string; rate_cents: number }> }>();
    expect(body.products).toEqual([expect.objectContaining({ id: productId, rate_cents: 1000 })]);
  });

  it("falls back to the base rate for a customer with no price tier at all", async () => {
    const productId = await insertProduct(env.DB, { baseRateCents: 1000 });
    const cookie = await sessionCookieFor(await insertCustomer(env.DB, { priceTierId: null }));

    const body = await (await get(cookie)).json<{ products: Array<{ id: string; rate_cents: number }> }>();
    expect(body.products).toEqual([expect.objectContaining({ id: productId, rate_cents: 1000 })]);
  });
});

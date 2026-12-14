// Checkout and order history, mounted at /api/orders. Same direct-router pattern as
// api.products.test.ts; Razorpay's Orders API is mocked via `vi.stubGlobal("fetch", ...)`, the
// established pattern for an external HTTP call (see admin.access.test.ts's JWKS mocking).
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiRouter } from "../src/modules/api/router";
import { createAuthRepository } from "../src/modules/auth/repository";
import { authCrypto } from "../src/security/crypto";
import { SESSION_COOKIE, CSRF_HEADER } from "../src/modules/auth/session";
import type { Bindings } from "../src/types";
import { insertCustomer, insertPriceTier, insertProduct } from "./fixtures";

const SECRET = "test-token-hash-secret-at-least-32-bytes!!";

function testEnv(overrides: Partial<Bindings> = {}): Bindings {
  return { ...env, TOKEN_HASH_SECRET: SECRET, ...overrides };
}

const RAZORPAY_ENV: Partial<Bindings> = {
  RAZORPAY_KEY_ID: "rzp_test_key",
  RAZORPAY_KEY_SECRET: "test-key-secret",
};

async function sessionFor(customerId: string): Promise<{ cookie: string; csrf: string }> {
  const session = await createAuthRepository(env.DB, SECRET).createSession(customerId);
  return { cookie: `${SESSION_COOKIE}=${session.token}`, csrf: await authCrypto(SECRET).mac("csrf", session.token) };
}

function mockRazorpayOrderCreate(razorpayOrderId = "order_rzp_1") {
  return vi.fn().mockImplementation(async () => new Response(
    JSON.stringify({ id: razorpayOrderId, amount: 0, currency: "INR" }),
    { status: 200 },
  ));
}

function get(path: string, cookie: string, bindingsOverride: Partial<Bindings> = {}) {
  return apiRouter.fetch(new Request(`https://localhost${path}`, { headers: { Cookie: cookie } }), testEnv(bindingsOverride));
}

function post(path: string, body: unknown, auth: { cookie: string; csrf: string }, bindingsOverride: Partial<Bindings> = {}) {
  return apiRouter.fetch(new Request(`https://localhost${path}`, {
    method: "POST",
    headers: { Cookie: auth.cookie, [CSRF_HEADER]: auth.csrf, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), testEnv(bindingsOverride));
}

describe("orders", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await reset();
  });

  describe("POST /api/orders", () => {
    it("refuses an unauthenticated request", async () => {
      const response = await apiRouter.fetch(
        new Request("https://localhost/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
        testEnv(),
      );
      expect(response.status).toBe(401);
    });

    it("503s when no payment provider is configured", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const response = await post(
        "/orders", { idempotencyKey: "key-one-1", items: [{ productId, quantity: 1 }] }, await sessionFor(customerId),
      );
      expect(response.status).toBe(503);
    });

    it("creates an order priced at the customer's own tier rate, and starts a Razorpay checkout", async () => {
      vi.stubGlobal("fetch", mockRazorpayOrderCreate("order_rzp_abc"));
      const tierId = await insertPriceTier(env.DB);
      const customerId = await insertCustomer(env.DB, { status: "active", priceTierId: tierId });
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      await env.DB.prepare(
        "INSERT INTO price_tier_products (price_tier_id, product_id, rate_cents) VALUES (?, ?, ?)",
      ).bind(tierId, productId, 420).run();

      const response = await post(
        "/orders", { idempotencyKey: "key-two-2", items: [{ productId, quantity: 3 }] },
        await sessionFor(customerId), RAZORPAY_ENV,
      );
      expect(response.status).toBe(201);
      const body = await response.json() as {
        order: { id: string; total_cents: number; payment_mode: string; payment_status: string };
        checkout: { razorpayOrderId: string };
      };
      expect(body.order.total_cents).toBe(420 * 3);
      expect(body.order.payment_mode).toBe("online");
      expect(body.order.payment_status).toBe("pending");
      expect(body.checkout.razorpayOrderId).toBe("order_rzp_abc");

      const payment = await env.DB.prepare(
        "SELECT provider, provider_ref, amount_cents FROM payments WHERE order_id = ?",
      ).bind(body.order.id).first<{ provider: string; provider_ref: string; amount_cents: number }>();
      expect(payment).toEqual({ provider: "razorpay", provider_ref: "order_rzp_abc", amount_cents: 1260 });
    });

    it("never trusts a client-submitted price — only server-resolved rates reach the total", async () => {
      vi.stubGlobal("fetch", mockRazorpayOrderCreate());
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });

      const response = await post(
        "/orders", { idempotencyKey: "key-three-3", items: [{ productId, quantity: 1, rateCents: 1 }] },
        await sessionFor(customerId), RAZORPAY_ENV,
      );
      // `rateCents` isn't part of the schema — strictObject on the item rejects the extra field outright.
      expect(response.status).toBe(400);
    });

    it("replays the same order instead of double-charging on a retried idempotency key", async () => {
      vi.stubGlobal("fetch", mockRazorpayOrderCreate());
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const auth = await sessionFor(customerId);
      const body = { idempotencyKey: "key-retry", items: [{ productId, quantity: 1 }] };

      const first = await post("/orders", body, auth, RAZORPAY_ENV);
      const second = await post("/orders", body, auth, RAZORPAY_ENV);
      expect(first.status).toBe(201);
      expect(second.status).toBe(200);
      expect(((await first.json()) as { order: { id: string } }).order.id)
        .toBe(((await second.json()) as { order: { id: string } }).order.id);

      const { results } = await env.DB.prepare("SELECT id FROM orders WHERE customer_id = ?").bind(customerId).all();
      expect(results).toHaveLength(1);
    });

    it("409s when the idempotency key belongs to a different customer", async () => {
      vi.stubGlobal("fetch", mockRazorpayOrderCreate());
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const firstCustomer = await insertCustomer(env.DB, { status: "active" });
      const secondCustomer = await insertCustomer(env.DB, { status: "active" });
      const body = { idempotencyKey: "shared-key", items: [{ productId, quantity: 1 }] };

      await post("/orders", body, await sessionFor(firstCustomer), RAZORPAY_ENV);
      const response = await post("/orders", body, await sessionFor(secondCustomer), RAZORPAY_ENV);
      expect(response.status).toBe(409);
    });

    it("rejects an inactive product", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { baseRateCents: 500, isActive: 0 });
      const response = await post(
        "/orders", { idempotencyKey: "key-four-4", items: [{ productId, quantity: 1 }] },
        await sessionFor(customerId), RAZORPAY_ENV,
      );
      expect(response.status).toBe(400);
    });

    it("502s when Razorpay rejects the order creation", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { description: "bad request" } }), { status: 400 })));
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const response = await post(
        "/orders", { idempotencyKey: "key-five-5", items: [{ productId, quantity: 1 }] },
        await sessionFor(customerId), RAZORPAY_ENV,
      );
      expect(response.status).toBe(502);

      const { results } = await env.DB.prepare("SELECT id FROM orders WHERE customer_id = ?").bind(customerId).all();
      expect(results).toHaveLength(0);
    });
  });

  describe("GET /api/orders and /api/orders/:id", () => {
    it("lists only the signed-in customer's own orders, newest first", async () => {
      vi.stubGlobal("fetch", mockRazorpayOrderCreate());
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const mine = await insertCustomer(env.DB, { status: "active" });
      const someoneElse = await insertCustomer(env.DB, { status: "active" });
      // unixepoch()-second columns tie within one test run — backdate the first order explicitly so
      // "newest first" has something to actually distinguish, rather than racing the clock.
      const olderResponse = await post("/orders", { idempotencyKey: "list-key-a", items: [{ productId, quantity: 1 }] }, await sessionFor(mine), RAZORPAY_ENV);
      const olderOrderId = ((await olderResponse.json()) as { order: { id: string } }).order.id;
      await env.DB.prepare("UPDATE orders SET created_at = created_at - 60 WHERE id = ?").bind(olderOrderId).run();
      await post("/orders", { idempotencyKey: "list-key-b", items: [{ productId, quantity: 2 }] }, await sessionFor(mine), RAZORPAY_ENV);
      await post("/orders", { idempotencyKey: "list-key-c", items: [{ productId, quantity: 1 }] }, await sessionFor(someoneElse), RAZORPAY_ENV);

      const response = await get("/orders", (await sessionFor(mine)).cookie);
      const body = await response.json() as { orders: Array<{ total_cents: number }> };
      expect(body.orders).toHaveLength(2);
      expect(body.orders[0].total_cents).toBe(1000);
    });

    it("404s for another customer's order", async () => {
      vi.stubGlobal("fetch", mockRazorpayOrderCreate());
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const owner = await insertCustomer(env.DB, { status: "active" });
      const other = await insertCustomer(env.DB, { status: "active" });
      const created = await post(
        "/orders", { idempotencyKey: "owner-key", items: [{ productId, quantity: 1 }] }, await sessionFor(owner), RAZORPAY_ENV,
      );
      const orderId = ((await created.json()) as { order: { id: string } }).order.id;

      const response = await get(`/orders/${orderId}`, (await sessionFor(other)).cookie);
      expect(response.status).toBe(404);
    });

    it("returns items and an empty status history for a freshly placed order", async () => {
      vi.stubGlobal("fetch", mockRazorpayOrderCreate());
      const productId = await insertProduct(env.DB, { name: "Widget", baseRateCents: 500 });
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const created = await post(
        "/orders", { idempotencyKey: "detail-key", items: [{ productId, quantity: 2 }] }, await sessionFor(customerId), RAZORPAY_ENV,
      );
      const orderId = ((await created.json()) as { order: { id: string } }).order.id;

      const response = await get(`/orders/${orderId}`, (await sessionFor(customerId)).cookie);
      const body = await response.json() as {
        items: Array<{ product_id: string; name: string; quantity: number; rate_cents: number }>;
        history: unknown[];
      };
      expect(body.items).toEqual([{ product_id: productId, name: "Widget", quantity: 2, rate_cents: 500 }]);
      expect(body.history).toEqual([]);
    });
  });
});

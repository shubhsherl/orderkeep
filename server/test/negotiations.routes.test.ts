// Customer-side price negotiation requests, mounted at /api/negotiations. Same direct-router
// pattern as test/orders.routes.test.ts.
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { apiRouter } from "../src/modules/api/router";
import { createAuthRepository } from "../src/modules/auth/repository";
import { authCrypto } from "../src/security/crypto";
import { SESSION_COOKIE, CSRF_HEADER } from "../src/modules/auth/session";
import type { Bindings } from "../src/types";
import { insertCustomer, insertNegotiation, insertOrder, insertProduct } from "./fixtures";

const SECRET = "test-token-hash-secret-at-least-32-bytes!!";

function testEnv(overrides: Partial<Bindings> = {}): Bindings {
  return { ...env, TOKEN_HASH_SECRET: SECRET, ...overrides };
}

async function sessionFor(customerId: string): Promise<{ cookie: string; csrf: string }> {
  const session = await createAuthRepository(env.DB, SECRET).createSession(customerId);
  return { cookie: `${SESSION_COOKIE}=${session.token}`, csrf: await authCrypto(SECRET).mac("csrf", session.token) };
}

function get(path: string, cookie: string) {
  return apiRouter.fetch(new Request(`https://localhost${path}`, { headers: { Cookie: cookie } }), testEnv());
}

function post(path: string, body: unknown, auth: { cookie: string; csrf: string }) {
  return apiRouter.fetch(new Request(`https://localhost${path}`, {
    method: "POST",
    headers: { Cookie: auth.cookie, [CSRF_HEADER]: auth.csrf, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), testEnv());
}

describe("negotiations", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  describe("POST /api/negotiations", () => {
    it("refuses an unauthenticated request", async () => {
      const response = await apiRouter.fetch(
        new Request("https://localhost/negotiations", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
        testEnv(),
      );
      expect(response.status).toBe(401);
    });

    it("creates a pending request, attaching the product's current name", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { name: "Widget" });
      const auth = await sessionFor(customerId);

      const response = await post("/negotiations", {
        items: [{ productId, quantity: 10, note: "can you match last month's rate?" }],
      }, auth);
      expect(response.status).toBe(201);
      const body = await response.json() as {
        negotiation: { id: string; status: string; items: Array<{ productId: string; name: string; quantity: number; note: string }> };
      };
      expect(body.negotiation.status).toBe("pending");
      expect(body.negotiation.items).toEqual([
        { productId, name: "Widget", quantity: 10, note: "can you match last month's rate?" },
      ]);

      const row = await env.DB.prepare("SELECT customer_id, status FROM price_negotiation_requests WHERE id = ?")
        .bind(body.negotiation.id).first<{ customer_id: string; status: string }>();
      expect(row).toEqual({ customer_id: customerId, status: "pending" });
    });

    it("rejects a discontinued product", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { isActive: 0 });
      const response = await post("/negotiations", { items: [{ productId, quantity: 1 }] }, await sessionFor(customerId));
      expect(response.status).toBe(400);
    });
  });

  describe("GET /api/negotiations and /api/negotiations/:id", () => {
    it("lists only the signed-in customer's own requests", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const otherId = await insertCustomer(env.DB, { status: "active" });
      await insertNegotiation(env.DB, { customerId });
      await insertNegotiation(env.DB, { customerId: otherId });

      const response = await get("/negotiations", (await sessionFor(customerId)).cookie);
      expect(response.status).toBe(200);
      const body = await response.json() as { negotiations: Array<{ id: string }> };
      expect(body.negotiations).toHaveLength(1);
    });

    it("404s, not 403s, for another customer's negotiation", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const otherId = await insertCustomer(env.DB, { status: "active" });
      const negotiationId = await insertNegotiation(env.DB, { customerId: otherId });

      const response = await get(`/negotiations/${negotiationId}`, (await sessionFor(customerId)).cookie);
      expect(response.status).toBe(404);
    });

    it("returns the negotiation's status and resulting order id once approved", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const orderId = await insertOrder(env.DB, { customerId });
      const negotiationId = await insertNegotiation(env.DB, { customerId, status: "approved", resultingOrderId: orderId });

      const response = await get(`/negotiations/${negotiationId}`, (await sessionFor(customerId)).cookie);
      expect(response.status).toBe(200);
      const body = await response.json() as { negotiation: { status: string; resultingOrderId: string } };
      expect(body.negotiation.status).toBe("approved");
      expect(body.negotiation.resultingOrderId).toBe(orderId);
    });
  });
});

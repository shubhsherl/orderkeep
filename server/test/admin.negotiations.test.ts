// Price-negotiation request resolution, mounted at /admin/api/negotiations. Same
// direct-router-via-adminRouter pattern as test/admin.orders.test.ts.
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { adminRouter } from "../src/modules/admin/router";
import type { Bindings } from "../src/types";
import { insertCustomer, insertNegotiation, insertProduct } from "./fixtures";

const LOCAL_ADMIN_SECRET = "test-local-admin-secret-32-bytes-minimum";
const adminEnv: Bindings = { ...env, ENVIRONMENT: "development", LOCAL_ADMIN_SECRET };

function request(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) {
  return adminRouter.fetch(new Request(`https://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${LOCAL_ADMIN_SECRET}`, ...headers },
    body,
  }), adminEnv);
}

const get = (path: string) => request("GET", path);
const post = (path: string, body: unknown) => request("POST", path, JSON.stringify(body), { "Content-Type": "application/json" });

describe("admin negotiations", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  describe("GET /admin/api/negotiations", () => {
    it("lists requests joined with the customer's name, filterable by status", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active", name: "Acme Pharmacy" });
      await insertNegotiation(env.DB, { customerId, status: "pending" });
      await insertNegotiation(env.DB, { customerId, status: "rejected" });

      const all = await get("/negotiations");
      expect((await all.json() as { negotiations: unknown[] }).negotiations).toHaveLength(2);

      const pendingOnly = await get("/negotiations?status=pending");
      const body = await pendingOnly.json() as { negotiations: Array<{ status: string; customerName: string }> };
      expect(body.negotiations).toHaveLength(1);
      expect(body.negotiations[0].status).toBe("pending");
      expect(body.negotiations[0].customerName).toBe("Acme Pharmacy");
    });
  });

  describe("GET /admin/api/negotiations/:id", () => {
    it("404s for a missing request", async () => {
      expect((await get("/negotiations/does-not-exist")).status).toBe(404);
    });

    it("returns the customer's contact details and requested items", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active", name: "Acme Pharmacy" });
      const productId = await insertProduct(env.DB, { name: "Widget" });
      const negotiationId = await insertNegotiation(env.DB, {
        customerId, items: [{ productId, quantity: 5, note: "bulk rate?" }],
      });

      const response = await get(`/negotiations/${negotiationId}`);
      expect(response.status).toBe(200);
      const body = await response.json() as { negotiation: { customer: { name: string }; items: Array<{ name: string }> } };
      expect(body.negotiation.customer.name).toBe("Acme Pharmacy");
      expect(body.negotiation.items).toEqual([{ productId, quantity: 5, note: "bulk rate?", name: "Widget" }]);
    });
  });

  describe("POST /admin/api/negotiations/:id/approve", () => {
    it("creates a credit order at the admin-set rate and links it back", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const negotiationId = await insertNegotiation(env.DB, { customerId, items: [{ productId, quantity: 10 }] });

      const response = await post(`/negotiations/${negotiationId}/approve`, {
        items: [{ productId, quantity: 10, rateCents: 420 }],
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { negotiation: { status: string; resultingOrderId: string } };
      expect(body.negotiation.status).toBe("approved");

      const order = await env.DB.prepare("SELECT customer_id, payment_mode, payment_status, total_cents, created_by FROM orders WHERE id = ?")
        .bind(body.negotiation.resultingOrderId).first();
      expect(order).toEqual({ customer_id: customerId, payment_mode: "credit", payment_status: "credit", total_cents: 4200, created_by: "admin" });

      const row = await env.DB.prepare("SELECT status, resulting_order_id FROM price_negotiation_requests WHERE id = ?")
        .bind(negotiationId).first();
      expect(row).toEqual({ status: "approved", resulting_order_id: body.negotiation.resultingOrderId });
    });

    it("rejects approving the same request twice", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const productId = await insertProduct(env.DB, { baseRateCents: 500 });
      const negotiationId = await insertNegotiation(env.DB, { customerId, items: [{ productId, quantity: 1 }] });
      const body = { items: [{ productId, quantity: 1, rateCents: 500 }] };

      expect((await post(`/negotiations/${negotiationId}/approve`, body)).status).toBe(200);
      expect((await post(`/negotiations/${negotiationId}/approve`, body)).status).toBe(409);
    });

    it("404s for a missing request", async () => {
      const response = await post("/negotiations/does-not-exist/approve", { items: [{ productId: "p", quantity: 1, rateCents: 1 }] });
      expect(response.status).toBe(404);
    });
  });

  describe("POST /admin/api/negotiations/:id/reject", () => {
    it("marks the request rejected without creating an order", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const negotiationId = await insertNegotiation(env.DB, { customerId });

      const response = await post(`/negotiations/${negotiationId}/reject`, { note: "out of stock" });
      expect(response.status).toBe(200);
      const row = await env.DB.prepare("SELECT status, resulting_order_id FROM price_negotiation_requests WHERE id = ?")
        .bind(negotiationId).first();
      expect(row).toEqual({ status: "rejected", resulting_order_id: null });
    });

    it("rejects rejecting an already-resolved request", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const negotiationId = await insertNegotiation(env.DB, { customerId, status: "rejected" });

      const response = await post(`/negotiations/${negotiationId}/reject`, {});
      expect(response.status).toBe(409);
    });
  });
});

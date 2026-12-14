// Create/update/suspend/invite, mounted at /admin/api/customers. Same direct-router-with-custom-env
// pattern as admin.customers.test.ts (loopback `exports.default.fetch` can't take a custom env).
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { adminRouter } from "../src/modules/admin/router";
import { createAuthRepository } from "../src/modules/auth/repository";
import type { Bindings } from "../src/types";
import { insertCustomer, insertPriceTier } from "./fixtures";

const LOCAL_ADMIN_SECRET = "test-local-admin-secret-32-bytes-minimum";
const TOKEN_HASH_SECRET = "test-token-hash-secret-at-least-32-bytes!!";
const adminEnv: Bindings = { ...env, ENVIRONMENT: "development", LOCAL_ADMIN_SECRET, TOKEN_HASH_SECRET };

function request(method: string, path: string, body?: unknown) {
  return adminRouter.fetch(new Request(`https://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${LOCAL_ADMIN_SECRET}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }), adminEnv);
}

const get = (path: string) => request("GET", path);
const post = (path: string, body: unknown = {}) => request("POST", path, body);
const patch = (path: string, body: unknown) => request("PATCH", path, body);

describe("admin customer management", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  describe("POST /admin/api/customers", () => {
    it("creates an invited customer from a phone number", async () => {
      const response = await post("/customers", { name: "Distributor One", phone: "+91 98765-43210" });
      expect(response.status).toBe(201);
      const body = await response.json() as { customer: { id: string; status: string; phone: string } };
      expect(body.customer.status).toBe("invited");
      expect(body.customer.phone).toBe("9876543210");

      expect((await get(`/customers/${body.customer.id}`)).status).toBe(200);
    });

    it("rejects a request with neither phone nor email", async () => {
      expect((await post("/customers", { name: "No Contact" })).status).toBe(400);
    });

    it("rejects a malformed phone number", async () => {
      expect((await post("/customers", { name: "Bad Phone", phone: "123" })).status).toBe(400);
    });

    it("rejects a malformed email address", async () => {
      expect((await post("/customers", { name: "Bad Email", email: "not-an-email" })).status).toBe(400);
    });

    it("rejects a malformed GSTIN", async () => {
      expect((await post("/customers", { name: "Bad GST", phone: "9876543210", gstin: "not-a-gstin" })).status).toBe(400);
    });

    it("rejects an unknown price tier", async () => {
      expect((await post("/customers", { name: "X", phone: "9876543210", priceTierId: "no-such-tier" })).status).toBe(400);
    });

    it("409s on a duplicate phone number", async () => {
      await insertCustomer(env.DB, { phone: "9876543210" });
      const response = await post("/customers", { name: "Duplicate", phone: "9876543210" });
      expect(response.status).toBe(409);
    });

    it("accepts a valid GSTIN and an existing price tier", async () => {
      const tierId = await insertPriceTier(env.DB, { name: "Tier A" });
      const response = await post("/customers", {
        name: "Compliant Distributor", phone: "9876543211", gstin: "29ABCDE1234F1Z5", priceTierId: tierId,
      });
      expect(response.status).toBe(201);
      const body = await response.json() as { customer: { gstin: string; price_tier_id: string } };
      expect(body.customer.gstin).toBe("29ABCDE1234F1Z5");
      expect(body.customer.price_tier_id).toBe(tierId);
    });
  });

  describe("GET /admin/api/customers/:id", () => {
    it("404s for an unknown customer", async () => {
      expect((await get("/customers/no-such-id")).status).toBe(404);
    });
  });

  describe("PATCH /admin/api/customers/:id", () => {
    it("updates a customer's name and price tier", async () => {
      const customerId = await insertCustomer(env.DB, { name: "Old Name" });
      const tierId = await insertPriceTier(env.DB);

      const response = await patch(`/customers/${customerId}`, { name: "New Name", priceTierId: tierId });
      expect(response.status).toBe(200);
      const body = await response.json() as { customer: { name: string; price_tier_id: string } };
      expect(body.customer.name).toBe("New Name");
      expect(body.customer.price_tier_id).toBe(tierId);
    });

    it("clears the GSTIN with an explicit null", async () => {
      const customerId = await insertCustomer(env.DB);
      await env.DB.prepare("UPDATE customers SET gstin = ? WHERE id = ?").bind("29ABCDE1234F1Z5", customerId).run();

      const response = await patch(`/customers/${customerId}`, { gstin: null });
      const body = await response.json() as { customer: { gstin: string | null } };
      expect(body.customer.gstin).toBeNull();
    });

    it("404s for an unknown customer", async () => {
      expect((await patch("/customers/no-such-id", { name: "X" })).status).toBe(404);
    });

    it("rejects an empty update", async () => {
      const customerId = await insertCustomer(env.DB);
      expect((await patch(`/customers/${customerId}`, {})).status).toBe(400);
    });

    it("409s when the new phone number collides with another customer", async () => {
      await insertCustomer(env.DB, { phone: "9876543210" });
      const customerId = await insertCustomer(env.DB, { phone: "9876543211" });
      expect((await patch(`/customers/${customerId}`, { phone: "9876543210" })).status).toBe(409);
    });
  });

  describe("POST /admin/api/customers/:id/status", () => {
    it("refuses to activate a customer who has never accepted an invite", async () => {
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const response = await post(`/customers/${customerId}/status`, { status: "active" });
      expect(response.status).toBe(409);
    });

    it("suspends an active customer and can reactivate them", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      await env.DB.prepare("UPDATE customers SET invite_only_accepted_at = ? WHERE id = ?").bind(1000, customerId).run();

      const suspended = await post(`/customers/${customerId}/status`, { status: "suspended" });
      expect(suspended.status).toBe(200);
      expect(((await suspended.json()) as { customer: { status: string } }).customer.status).toBe("suspended");

      const reactivated = await post(`/customers/${customerId}/status`, { status: "active" });
      expect(reactivated.status).toBe(200);
      expect(((await reactivated.json()) as { customer: { status: string } }).customer.status).toBe("active");
    });
  });

  describe("POST /admin/api/customers/:id/invites", () => {
    it("issues an 'enroll' invite for a never-accepted customer that actually redeems", async () => {
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const response = await post(`/customers/${customerId}/invites`);
      expect(response.status).toBe(201);
      const body = await response.json() as { invite: { code: string; purpose: string; expiresAt: number } };
      expect(body.invite.purpose).toBe("enroll");

      const redemption = await createAuthRepository(env.DB, TOKEN_HASH_SECRET).redeemInvite(body.invite.code);
      expect(redemption?.customer.id).toBe(customerId);
    });

    it("issues a 'recover' invite for a customer who already accepted one before", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      await env.DB.prepare("UPDATE customers SET invite_only_accepted_at = ? WHERE id = ?").bind(1000, customerId).run();

      const response = await post(`/customers/${customerId}/invites`);
      const body = await response.json() as { invite: { purpose: string } };
      expect(body.invite.purpose).toBe("recover");
    });

    it("revokes the previous unredeemed invite when issuing a new one", async () => {
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const first = await (await post(`/customers/${customerId}/invites`)).json() as { invite: { id: string; code: string } };
      await post(`/customers/${customerId}/invites`);

      const row = await env.DB.prepare("SELECT revoked_at FROM invite_codes WHERE id = ?").bind(first.invite.id).first<{ revoked_at: number | null }>();
      expect(row?.revoked_at).not.toBeNull();
      expect(await createAuthRepository(env.DB, TOKEN_HASH_SECRET).redeemInvite(first.invite.code)).toBeNull();
    });

    it("404s for an unknown customer", async () => {
      expect((await post("/customers/no-such-id/invites")).status).toBe(404);
    });
  });

  describe("GET /admin/api/customers/:id/invites", () => {
    it("lists issued invites newest-first, without the code hash", async () => {
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      await post(`/customers/${customerId}/invites`);

      const response = await get(`/customers/${customerId}/invites`);
      const body = await response.json() as { invites: Array<Record<string, unknown>> };
      expect(body.invites).toHaveLength(1);
      expect(body.invites[0]).not.toHaveProperty("code_hash");
      expect(body.invites[0].purpose).toBe("enroll");
    });
  });

  describe("POST /admin/api/customers/:id/invites/:inviteId/revoke", () => {
    it("revokes a live invite", async () => {
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const issued = await (await post(`/customers/${customerId}/invites`)).json() as { invite: { id: string; code: string } };

      const response = await post(`/customers/${customerId}/invites/${issued.invite.id}/revoke`);
      expect(response.status).toBe(200);
      expect(await createAuthRepository(env.DB, TOKEN_HASH_SECRET).redeemInvite(issued.invite.code)).toBeNull();
    });

    it("404s when the invite is already revoked", async () => {
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const issued = await (await post(`/customers/${customerId}/invites`)).json() as { invite: { id: string } };
      await post(`/customers/${customerId}/invites/${issued.invite.id}/revoke`);

      expect((await post(`/customers/${customerId}/invites/${issued.invite.id}/revoke`)).status).toBe(404);
    });
  });
});

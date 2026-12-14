// Price tiers, products, and per-tier rate overrides, mounted at /admin/api/price-tiers and
// /admin/api/products. Same direct-router-with-custom-env pattern as the other admin test files.
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { adminRouter } from "../src/modules/admin/router";
import type { Bindings } from "../src/types";
import { insertPriceTier, insertProduct } from "./fixtures";

const LOCAL_ADMIN_SECRET = "test-local-admin-secret-32-bytes-minimum";
const adminEnv: Bindings = { ...env, ENVIRONMENT: "development", LOCAL_ADMIN_SECRET };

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
const put = (path: string, body: unknown) => request("PUT", path, body);
const del = (path: string) => request("DELETE", path);

describe("admin catalog", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  describe("POST /admin/api/price-tiers", () => {
    it("creates a price tier", async () => {
      const response = await post("/price-tiers", { name: "Tier A" });
      expect(response.status).toBe(201);
      const body = await response.json() as { priceTier: { id: string; name: string } };
      expect(body.priceTier.name).toBe("Tier A");

      const list = await (await get("/price-tiers")).json() as { priceTiers: Array<{ id: string }> };
      expect(list.priceTiers.map((t) => t.id)).toContain(body.priceTier.id);
    });

    it("rejects an empty name", async () => {
      expect((await post("/price-tiers", { name: "" })).status).toBe(400);
    });
  });

  describe("PATCH /admin/api/price-tiers/:id", () => {
    it("renames a price tier", async () => {
      const tierId = await insertPriceTier(env.DB, { name: "Old" });
      const response = await patch(`/price-tiers/${tierId}`, { name: "New" });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { priceTier: { name: string } }).priceTier.name).toBe("New");
    });

    it("404s for an unknown tier", async () => {
      expect((await patch("/price-tiers/no-such-tier", { name: "X" })).status).toBe(404);
    });
  });

  describe("GET /admin/api/price-tiers/:id/rates", () => {
    it("shows base rate where no override exists, and the override where one does", async () => {
      const tierId = await insertPriceTier(env.DB);
      const overriddenId = await insertProduct(env.DB, { name: "Overridden", baseRateCents: 500 });
      const plainId = await insertProduct(env.DB, { name: "Plain", baseRateCents: 300 });
      await env.DB.prepare(
        "INSERT INTO price_tier_products (price_tier_id, product_id, rate_cents) VALUES (?, ?, ?)",
      ).bind(tierId, overriddenId, 450).run();

      const body = await (await get(`/price-tiers/${tierId}/rates`)).json() as {
        rates: Array<{ product_id: string; base_rate_cents: number; override_rate_cents: number | null }>;
      };
      expect(body.rates).toEqual(expect.arrayContaining([
        expect.objectContaining({ product_id: overriddenId, base_rate_cents: 500, override_rate_cents: 450 }),
        expect.objectContaining({ product_id: plainId, base_rate_cents: 300, override_rate_cents: null }),
      ]));
    });

    it("404s for an unknown tier", async () => {
      expect((await get("/price-tiers/no-such-tier/rates")).status).toBe(404);
    });
  });

  describe("POST /admin/api/products", () => {
    it("creates a product", async () => {
      const response = await post("/products", { name: "Tablet X", baseRateCents: 1000, mrpCents: 1500 });
      expect(response.status).toBe(201);
      const body = await response.json() as { product: { id: string; name: string; is_active: number } };
      expect(body.product.name).toBe("Tablet X");
      expect(body.product.is_active).toBe(1);
    });

    it("creates an inactive product when isActive is false", async () => {
      const response = await post("/products", { name: "Discontinued", baseRateCents: 1000, isActive: false });
      const body = await response.json() as { product: { is_active: number } };
      expect(body.product.is_active).toBe(0);
    });

    it("rejects a negative base rate", async () => {
      expect((await post("/products", { name: "Bad", baseRateCents: -1 })).status).toBe(400);
    });

    it("rejects a non-integer base rate", async () => {
      expect((await post("/products", { name: "Bad", baseRateCents: 10.5 })).status).toBe(400);
    });
  });

  describe("GET /admin/api/products/:id", () => {
    it("404s for an unknown product", async () => {
      expect((await get("/products/no-such-product")).status).toBe(404);
    });
  });

  describe("PATCH /admin/api/products/:id", () => {
    it("updates fields and can deactivate", async () => {
      const productId = await insertProduct(env.DB, { name: "Old Name" });
      const response = await patch(`/products/${productId}`, { name: "New Name", isActive: false });
      expect(response.status).toBe(200);
      const body = await response.json() as { product: { name: string; is_active: number } };
      expect(body.product.name).toBe("New Name");
      expect(body.product.is_active).toBe(0);
    });

    it("404s for an unknown product", async () => {
      expect((await patch("/products/no-such-product", { name: "X" })).status).toBe(404);
    });

    it("rejects an empty update", async () => {
      const productId = await insertProduct(env.DB);
      expect((await patch(`/products/${productId}`, {})).status).toBe(400);
    });
  });

  describe("PUT /admin/api/products/:id/price-tiers/:tierId", () => {
    it("sets a rate override, and overwrites it on a second call", async () => {
      const productId = await insertProduct(env.DB);
      const tierId = await insertPriceTier(env.DB);

      expect((await put(`/products/${productId}/price-tiers/${tierId}`, { rateCents: 400 })).status).toBe(200);
      await put(`/products/${productId}/price-tiers/${tierId}`, { rateCents: 420 });

      const row = await env.DB.prepare(
        "SELECT rate_cents FROM price_tier_products WHERE price_tier_id = ? AND product_id = ?",
      ).bind(tierId, productId).first<{ rate_cents: number }>();
      expect(row?.rate_cents).toBe(420);
    });

    it("404s for an unknown product", async () => {
      const tierId = await insertPriceTier(env.DB);
      expect((await put(`/products/no-such-product/price-tiers/${tierId}`, { rateCents: 100 })).status).toBe(404);
    });

    it("404s for an unknown tier", async () => {
      const productId = await insertProduct(env.DB);
      expect((await put(`/products/${productId}/price-tiers/no-such-tier`, { rateCents: 100 })).status).toBe(404);
    });

    it("rejects a negative rate", async () => {
      const productId = await insertProduct(env.DB);
      const tierId = await insertPriceTier(env.DB);
      expect((await put(`/products/${productId}/price-tiers/${tierId}`, { rateCents: -5 })).status).toBe(400);
    });
  });

  describe("DELETE /admin/api/products/:id/price-tiers/:tierId", () => {
    it("clears an override, leaving the base rate as the fallback", async () => {
      const productId = await insertProduct(env.DB, { baseRateCents: 777 });
      const tierId = await insertPriceTier(env.DB);
      await put(`/products/${productId}/price-tiers/${tierId}`, { rateCents: 400 });

      const response = await del(`/products/${productId}/price-tiers/${tierId}`);
      expect(response.status).toBe(200);

      const rates = await (await get(`/price-tiers/${tierId}/rates`)).json() as {
        rates: Array<{ product_id: string; base_rate_cents: number; override_rate_cents: number | null }>;
      };
      expect(rates.rates.find((r) => r.product_id === productId)).toEqual(
        expect.objectContaining({ base_rate_cents: 777, override_rate_cents: null }),
      );
    });

    it("404s when there is no override to clear", async () => {
      const productId = await insertProduct(env.DB);
      const tierId = await insertPriceTier(env.DB);
      expect((await del(`/products/${productId}/price-tiers/${tierId}`)).status).toBe(404);
    });
  });
});

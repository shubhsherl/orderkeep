// Order queue, status transitions, tracking, and documents, mounted at /admin/api/orders. Same
// direct-router-via-adminRouter pattern as test/admin.catalog.test.ts.
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { adminRouter } from "../src/modules/admin/router";
import type { Bindings } from "../src/types";
import { insertCustomer, insertOrder, insertProduct } from "./fixtures";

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
const patch = (path: string, body: unknown) => request("PATCH", path, JSON.stringify(body), { "Content-Type": "application/json" });

async function insertOrderWithItem(overrides: Partial<{ customerId: string; status: string }> = {}): Promise<{ orderId: string; customerId: string; productId: string }> {
  const customerId = overrides.customerId ?? await insertCustomer(env.DB, { status: "active" });
  const productId = await insertProduct(env.DB, { name: "Widget", baseRateCents: 500 });
  const orderId = await insertOrder(env.DB, { customerId, status: overrides.status });
  await env.DB.prepare("INSERT INTO order_items (id, order_id, product_id, quantity, rate_cents) VALUES (?, ?, ?, ?, ?)")
    .bind(`item-${orderId}`, orderId, productId, 2, 500).run();
  return { orderId, customerId, productId };
}

describe("admin orders", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  describe("GET /admin/api/orders", () => {
    it("lists orders newest first, joined with the customer's name", async () => {
      const { customerId } = await insertOrderWithItem();
      await env.DB.prepare("UPDATE customers SET name = ? WHERE id = ?").bind("Acme Pharmacy", customerId).run();
      const olderOrder = await insertOrder(env.DB, { customerId });
      await env.DB.prepare("UPDATE orders SET created_at = created_at - 60 WHERE id = ?").bind(olderOrder).run();

      const response = await get("/orders");
      expect(response.status).toBe(200);
      const body = await response.json() as { orders: Array<{ id: string; customer_name: string }> };
      expect(body.orders).toHaveLength(2);
      expect(body.orders[0].id).not.toBe(olderOrder);
      expect(body.orders.every((order) => order.customer_name === "Acme Pharmacy")).toBe(true);
    });

    it("filters by status", async () => {
      const customerId = await insertCustomer(env.DB, { status: "active" });
      await insertOrder(env.DB, { customerId, status: "placed" });
      await insertOrder(env.DB, { customerId, status: "delivered" });

      const response = await get("/orders?status=delivered");
      const body = await response.json() as { orders: Array<{ status: string }> };
      expect(body.orders).toHaveLength(1);
      expect(body.orders[0].status).toBe("delivered");
    });

    it("filters by customerId", async () => {
      const mine = await insertCustomer(env.DB, { status: "active" });
      const other = await insertCustomer(env.DB, { status: "active" });
      await insertOrder(env.DB, { customerId: mine });
      await insertOrder(env.DB, { customerId: other });

      const response = await get(`/orders?customerId=${mine}`);
      const body = await response.json() as { orders: unknown[] };
      expect(body.orders).toHaveLength(1);
    });
  });

  describe("GET /admin/api/orders/:id", () => {
    it("404s for an unknown order", async () => {
      expect((await get("/orders/does-not-exist")).status).toBe(404);
    });

    it("returns the order, customer, items, history, documents and payments together", async () => {
      const { orderId, productId } = await insertOrderWithItem();

      const response = await get(`/orders/${orderId}`);
      expect(response.status).toBe(200);
      const body = await response.json() as {
        order: { id: string };
        customer: { name: string };
        items: Array<{ product_id: string; name: string; quantity: number }>;
        history: unknown[];
        documents: unknown[];
        payments: unknown[];
      };
      expect(body.order.id).toBe(orderId);
      expect(body.customer.name).toBe("Customer");
      expect(body.items).toEqual([{ product_id: productId, name: "Widget", quantity: 2, rate_cents: 500 }]);
      expect(body.history).toEqual([]);
      expect(body.documents).toEqual([]);
      expect(body.payments).toEqual([]);
    });
  });

  describe("PATCH /admin/api/orders/:id/status", () => {
    it("404s for an unknown order", async () => {
      expect((await patch("/orders/does-not-exist/status", { status: "confirmed" })).status).toBe(404);
    });

    it("moves a placed order to confirmed and records the transition with its note", async () => {
      const { orderId } = await insertOrderWithItem({ status: "placed" });

      const response = await patch(`/orders/${orderId}/status`, { status: "confirmed", note: "Stock verified" });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { order: { status: string } }).order.status).toBe("confirmed");

      const history = await env.DB.prepare(
        "SELECT status, note, changed_by FROM order_status_history WHERE order_id = ?",
      ).bind(orderId).all<{ status: string; note: string; changed_by: string }>();
      expect(history.results).toEqual([{ status: "confirmed", note: "Stock verified", changed_by: "local" }]);
    });

    it("rejects a transition that skips ahead (placed -> shipped)", async () => {
      const { orderId } = await insertOrderWithItem({ status: "placed" });
      const response = await patch(`/orders/${orderId}/status`, { status: "shipped" });
      expect(response.status).toBe(409);

      const order = await env.DB.prepare("SELECT status FROM orders WHERE id = ?").bind(orderId).first<{ status: string }>();
      expect(order?.status).toBe("placed");
    });

    it("rejects a self-transition", async () => {
      const { orderId } = await insertOrderWithItem({ status: "confirmed" });
      const response = await patch(`/orders/${orderId}/status`, { status: "confirmed" });
      expect(response.status).toBe(409);
    });

    it("rejects any transition out of a terminal state (delivered)", async () => {
      const { orderId } = await insertOrderWithItem({ status: "delivered" });
      const response = await patch(`/orders/${orderId}/status`, { status: "on_hold" });
      expect(response.status).toBe(409);
    });

    it("lets a held order resume forward (on_hold -> packed)", async () => {
      const { orderId } = await insertOrderWithItem({ status: "on_hold" });
      const response = await patch(`/orders/${orderId}/status`, { status: "packed" });
      expect(response.status).toBe(200);
    });

    it("rejects an unknown status value", async () => {
      const { orderId } = await insertOrderWithItem({ status: "placed" });
      const response = await patch(`/orders/${orderId}/status`, { status: "shipped_twice" });
      expect(response.status).toBe(400);
    });

    it("appends to history on each transition rather than replacing it", async () => {
      const { orderId } = await insertOrderWithItem({ status: "placed" });
      await patch(`/orders/${orderId}/status`, { status: "confirmed" });
      await patch(`/orders/${orderId}/status`, { status: "packed" });

      const history = await env.DB.prepare(
        "SELECT status FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC",
      ).bind(orderId).all<{ status: string }>();
      expect(history.results.map((row) => row.status)).toEqual(["confirmed", "packed"]);
    });
  });

  describe("PATCH /admin/api/orders/:id/tracking", () => {
    it("sets courier, reference and url on the order", async () => {
      const { orderId } = await insertOrderWithItem();
      const response = await patch(`/orders/${orderId}/tracking`, {
        courier: "BlueDart", reference: "AWB123", url: "https://track.example.com/AWB123",
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { order: { tracking_courier: string; tracking_reference: string; tracking_url: string } };
      expect(body.order.tracking_courier).toBe("BlueDart");
      expect(body.order.tracking_reference).toBe("AWB123");
      expect(body.order.tracking_url).toBe("https://track.example.com/AWB123");
    });

    it("clears tracking when all three fields are explicitly nulled", async () => {
      const { orderId } = await insertOrderWithItem();
      await patch(`/orders/${orderId}/tracking`, { courier: "BlueDart", reference: "AWB123", url: "https://track.example.com/AWB123" });

      const response = await patch(`/orders/${orderId}/tracking`, { courier: null, reference: null, url: null });
      expect(response.status).toBe(200);
      const body = await response.json() as { order: { tracking_courier: string | null } };
      expect(body.order.tracking_courier).toBeNull();
    });

    it("rejects a non-URL tracking link", async () => {
      const { orderId } = await insertOrderWithItem();
      const response = await patch(`/orders/${orderId}/tracking`, { courier: "BlueDart", reference: "AWB123", url: "not-a-url" });
      expect(response.status).toBe(400);
    });
  });

  describe("POST /admin/api/orders/:id/documents", () => {
    it("uploads a document, stores it in R2, and lists it on the order", async () => {
      const { orderId } = await insertOrderWithItem();
      const form = new FormData();
      form.set("type", "invoice");
      form.set("file", new File([new Uint8Array([1, 2, 3, 4])], "invoice.pdf", { type: "application/pdf" }));

      const response = await request("POST", `/orders/${orderId}/documents`, form);
      expect(response.status).toBe(201);
      const body = await response.json() as { document: { id: string; type: string } };
      expect(body.document.type).toBe("invoice");

      const detail = await get(`/orders/${orderId}`);
      const detailBody = await detail.json() as { documents: Array<{ id: string; type: string }> };
      expect(detailBody.documents).toEqual([{ id: body.document.id, type: "invoice", uploaded_by: "local", created_at: expect.any(Number) }]);
    });

    it("rejects an upload with no type", async () => {
      const { orderId } = await insertOrderWithItem();
      const form = new FormData();
      form.set("file", new File([new Uint8Array([1])], "x.pdf", { type: "application/pdf" }));
      const response = await request("POST", `/orders/${orderId}/documents`, form);
      expect(response.status).toBe(400);
    });

    it("rejects an upload with no file", async () => {
      const { orderId } = await insertOrderWithItem();
      const form = new FormData();
      form.set("type", "invoice");
      const response = await request("POST", `/orders/${orderId}/documents`, form);
      expect(response.status).toBe(400);
    });

    it("404s for an unknown order", async () => {
      const form = new FormData();
      form.set("type", "invoice");
      form.set("file", new File([new Uint8Array([1])], "x.pdf"));
      const response = await request("POST", "/orders/does-not-exist/documents", form);
      expect(response.status).toBe(404);
    });
  });

  describe("GET /admin/api/orders/:id/documents/:docId", () => {
    it("downloads an uploaded document's original bytes and content type", async () => {
      const { orderId } = await insertOrderWithItem();
      const form = new FormData();
      form.set("type", "invoice");
      form.set("file", new File([new Uint8Array([9, 9, 9])], "invoice.pdf", { type: "application/pdf" }));
      const uploadResponse = await request("POST", `/orders/${orderId}/documents`, form);
      const docId = ((await uploadResponse.json()) as { document: { id: string } }).document.id;

      const response = await get(`/orders/${orderId}/documents/${docId}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/pdf");
      expect(response.headers.get("Content-Disposition")).toContain("invoice.pdf");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([9, 9, 9]));
    });

    it("404s for a document id belonging to a different order", async () => {
      const first = await insertOrderWithItem();
      const second = await insertOrderWithItem();
      const form = new FormData();
      form.set("type", "invoice");
      form.set("file", new File([new Uint8Array([1])], "x.pdf"));
      const uploadResponse = await request("POST", `/orders/${first.orderId}/documents`, form);
      const docId = ((await uploadResponse.json()) as { document: { id: string } }).document.id;

      const response = await get(`/orders/${second.orderId}/documents/${docId}`);
      expect(response.status).toBe(404);
    });
  });
});

// Razorpay webhook settlement, mounted at /api/payments/razorpay/webhook — no customer session;
// the caller is authenticated by HMAC signature instead (see src/modules/payments/webhook.ts).
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, afterEach, describe, expect, it } from "vitest";

import { razorpayWebhookRouter } from "../src/modules/payments/webhook";
import type { Bindings } from "../src/types";
import { insertCustomer, insertOrder, insertPayment } from "./fixtures";

const WEBHOOK_SECRET = "test-webhook-secret";

function testEnv(overrides: Partial<Bindings> = {}): Bindings {
  return {
    ...env,
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "test-key-secret",
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ...overrides,
  };
}

async function signedBody(body: unknown, secret = WEBHOOK_SECRET): Promise<{ raw: string; signature: string }> {
  const raw = JSON.stringify(body);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  return { raw, signature: Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("") };
}

function capturedEvent(razorpayOrderId: string, paymentId = "pay_abc") {
  return { event: "payment.captured", payload: { payment: { entity: { id: paymentId, order_id: razorpayOrderId } } } };
}

async function post(body: BodyInit, signature: string, bindingsOverride: Partial<Bindings> = {}) {
  return razorpayWebhookRouter.fetch(
    new Request("https://localhost/", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Razorpay-Signature": signature },
      body,
    }),
    testEnv(bindingsOverride),
  );
}

describe("razorpay webhook", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  it("503s when no webhook secret is configured", async () => {
    const { raw, signature } = await signedBody(capturedEvent("order_x"));
    const response = await post(raw, signature, { RAZORPAY_WEBHOOK_SECRET: undefined });
    expect(response.status).toBe(503);
  });

  it("rejects a request with a missing signature header", async () => {
    const { raw } = await signedBody(capturedEvent("order_x"));
    const response = await razorpayWebhookRouter.fetch(
      new Request("https://localhost/", { method: "POST", headers: { "Content-Type": "application/json" }, body: raw }),
      testEnv(),
    );
    expect(response.status).toBe(400);
  });

  it("rejects a forged signature", async () => {
    const { raw } = await signedBody(capturedEvent("order_x"));
    const response = await post(raw, "0".repeat(64));
    expect(response.status).toBe(400);
  });

  it("rejects a signature computed over a different body than the one delivered", async () => {
    const { signature } = await signedBody(capturedEvent("order_x"));
    const response = await post(JSON.stringify(capturedEvent("order_y")), signature);
    expect(response.status).toBe(400);
  });

  it("acks, without erroring, an event for a provider_ref this deployment never created", async () => {
    const { raw, signature } = await signedBody(capturedEvent("order_unknown"));
    const response = await post(raw, signature);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
  });

  it("acks an event type it doesn't act on without touching the order", async () => {
    const customerId = await insertCustomer(env.DB, { status: "active" });
    const orderId = await insertOrder(env.DB, { customerId, paymentStatus: "pending" });
    await insertPayment(env.DB, { orderId, providerRef: "order_rzp_refund", status: "created" });
    const { raw, signature } = await signedBody({
      event: "refund.processed",
      payload: { payment: { entity: { id: "pay_x", order_id: "order_rzp_refund" } } },
    });

    const response = await post(raw, signature);
    expect(response.status).toBe(200);
    const order = await env.DB.prepare("SELECT payment_status FROM orders WHERE id = ?").bind(orderId).first<{ payment_status: string }>();
    expect(order?.payment_status).toBe("pending");
  });

  it("marks the order paid and the payment succeeded on payment.captured", async () => {
    const customerId = await insertCustomer(env.DB, { status: "active" });
    const orderId = await insertOrder(env.DB, { customerId, paymentStatus: "pending" });
    const paymentId = await insertPayment(env.DB, { orderId, providerRef: "order_rzp_1", status: "created" });
    const { raw, signature } = await signedBody(capturedEvent("order_rzp_1"));

    const response = await post(raw, signature);
    expect(response.status).toBe(200);

    const order = await env.DB.prepare("SELECT payment_status, settlement_token FROM orders WHERE id = ?")
      .bind(orderId).first<{ payment_status: string; settlement_token: string | null }>();
    expect(order?.payment_status).toBe("paid");
    expect(order?.settlement_token).not.toBeNull();

    const payment = await env.DB.prepare("SELECT status FROM payments WHERE id = ?").bind(paymentId).first<{ status: string }>();
    expect(payment?.status).toBe("succeeded");
  });

  it("marks the order failed, not paid, on payment.failed", async () => {
    const customerId = await insertCustomer(env.DB, { status: "active" });
    const orderId = await insertOrder(env.DB, { customerId, paymentStatus: "pending" });
    const paymentId = await insertPayment(env.DB, { orderId, providerRef: "order_rzp_2", status: "created" });
    const { raw, signature } = await signedBody({
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_fail", order_id: "order_rzp_2" } } },
    });

    const response = await post(raw, signature);
    expect(response.status).toBe(200);

    const order = await env.DB.prepare("SELECT payment_status FROM orders WHERE id = ?").bind(orderId).first<{ payment_status: string }>();
    expect(order?.payment_status).toBe("failed");
    const payment = await env.DB.prepare("SELECT status FROM payments WHERE id = ?").bind(paymentId).first<{ status: string }>();
    expect(payment?.status).toBe("failed");
  });

  it("never double-settles a redelivered event — the money-path guarantee this handler exists for", async () => {
    const customerId = await insertCustomer(env.DB, { status: "active" });
    const orderId = await insertOrder(env.DB, { customerId, paymentStatus: "pending" });
    await insertPayment(env.DB, { orderId, providerRef: "order_rzp_3", status: "created" });
    const { raw, signature } = await signedBody(capturedEvent("order_rzp_3"));

    const first = await post(raw, signature);
    const second = await post(raw, signature);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ received: true });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ received: true, alreadyProcessed: true });

    const history = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM activity_log WHERE action = 'payment_captured'",
    ).first<{ n: number }>();
    expect(history?.n).toBe(1);
  });
});

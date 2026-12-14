// Compliance tests for the money-path integrity rules added in
// migrations/0002_order_integrity.sql, written before any checkout or
// payment-webhook code exists (see docs/PLAN.md Phase 3). Each test pins
// one rule the schema is relied on to enforce, so a future migration can't
// silently drop a constraint these guarantees depend on.
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertCustomer, insertOrder, insertPayment } from "./fixtures";

describe("order/payment schema integrity", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  it("rejects a second order with the same idempotency key", async () => {
    const customerId = await insertCustomer(env.DB);
    await insertOrder(env.DB, { customerId, idempotencyKey: "checkout-key-1" });

    await expect(
      insertOrder(env.DB, { customerId, idempotencyKey: "checkout-key-1" }),
    ).rejects.toThrow(/UNIQUE constraint/i);
  });

  it("allows multiple admin-created orders with no idempotency key", async () => {
    const customerId = await insertCustomer(env.DB);
    await insertOrder(env.DB, { customerId, createdBy: "admin", idempotencyKey: null });
    await insertOrder(env.DB, { customerId, createdBy: "admin", idempotencyKey: null });

    const { results } = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM orders WHERE customer_id = ?",
    )
      .bind(customerId)
      .all<{ count: number }>();
    expect(results[0]?.count).toBe(2);
  });

  it("rejects an order status outside the defined lifecycle", async () => {
    const customerId = await insertCustomer(env.DB);

    await expect(insertOrder(env.DB, { customerId, status: "shipped_twice" })).rejects.toThrow(
      /CHECK constraint/i,
    );
  });

  it("rejects a payment mode other than online or credit", async () => {
    const customerId = await insertCustomer(env.DB);

    await expect(insertOrder(env.DB, { customerId, paymentMode: "cash" })).rejects.toThrow(
      /CHECK constraint/i,
    );
  });

  it("leaves settlement_token unset until a webhook claims it", async () => {
    const customerId = await insertCustomer(env.DB);
    const orderId = await insertOrder(env.DB, { customerId });

    const order = await env.DB.prepare("SELECT settlement_token FROM orders WHERE id = ?")
      .bind(orderId)
      .first<{ settlement_token: string | null }>();
    expect(order?.settlement_token).toBeNull();
  });

  it("defaults a payment's refunded amount to zero", async () => {
    const customerId = await insertCustomer(env.DB);
    const orderId = await insertOrder(env.DB, { customerId });
    const paymentId = await insertPayment(env.DB, { orderId });

    const payment = await env.DB.prepare(
      "SELECT refunded_amount_cents FROM payments WHERE id = ?",
    )
      .bind(paymentId)
      .first<{ refunded_amount_cents: number }>();
    expect(payment?.refunded_amount_cents).toBe(0);
  });

  it("rejects a payment status outside the defined lifecycle", async () => {
    const customerId = await insertCustomer(env.DB);
    const orderId = await insertOrder(env.DB, { customerId });

    await expect(
      insertPayment(env.DB, { orderId, status: "pending_forever" }),
    ).rejects.toThrow(/CHECK constraint/i);
  });
});

// Mounted directly at /api/payments/razorpay/webhook (no customer session — the caller is Razorpay's
// own servers, authenticated by signature instead). Settles a payment: claims `orders.settlement_token`
// before writing anything else so a redelivered webhook event (Razorpay retries on anything but a 2xx)
// can never double-process the same attempt — see migrations/0002_order_integrity.sql.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import { recordActivity } from "../../activity/record";
import { onError } from "../../http/errors";
import { verifyRazorpayWebhookSignature } from "../../payments/razorpay";
import { loadSettings, razorpayConfig } from "../../settings/service";
import type { Bindings } from "../../types";

interface RazorpayPaymentEntity { id: string; order_id: string }
interface RazorpayWebhookBody { event: string; payload?: { payment?: { entity?: RazorpayPaymentEntity } } }

const SETTLING_EVENTS: Record<string, true> = { "payment.captured": true, "payment.failed": true };

export const razorpayWebhookRouter = new Hono<{ Bindings: Bindings }>();
razorpayWebhookRouter.onError(onError);

razorpayWebhookRouter.post("/", async (c) => {
  const config = razorpayConfig(c.env, await loadSettings(c.env));
  if (!config?.webhookSecret) throw new HTTPException(503, { message: "The payment webhook is not configured" });

  // Verified over the exact bytes Razorpay signed — read as text before any JSON parsing.
  const rawBody = await c.req.text();
  const signature = c.req.header("X-Razorpay-Signature");
  if (!signature || !(await verifyRazorpayWebhookSignature(rawBody, signature, config.webhookSecret))) {
    throw new HTTPException(400, { message: "Invalid webhook signature" });
  }

  let body: RazorpayWebhookBody;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw new HTTPException(400, { message: "Malformed webhook body" });
  }

  const entity = body.payload?.payment?.entity;
  // Events this deployment doesn't act on (refunds, authorization-only, etc.) are acknowledged, not
  // rejected — a non-2xx here just earns endless Razorpay retries for something we'll never process.
  if (!entity || !SETTLING_EVENTS[body.event]) return c.json({ received: true });

  const payment = await c.env.DB.prepare(
    "SELECT id, order_id FROM payments WHERE provider = 'razorpay' AND provider_ref = ?",
  ).bind(entity.order_id).first<{ id: string; order_id: string }>();
  if (!payment) return c.json({ received: true });

  const claim = await c.env.DB.prepare(
    "UPDATE orders SET settlement_token = ? WHERE id = ? AND settlement_token IS NULL",
  ).bind(crypto.randomUUID(), payment.order_id).run();
  if (claim.meta.changes === 0) return c.json({ received: true, alreadyProcessed: true });

  const succeeded = body.event === "payment.captured";
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE payments SET status = ? WHERE id = ?").bind(succeeded ? "succeeded" : "failed", payment.id),
    c.env.DB.prepare("UPDATE orders SET payment_status = ? WHERE id = ?").bind(succeeded ? "paid" : "failed", payment.order_id),
  ]);
  await recordActivity(c.env.DB, {
    actor: { type: "system" }, channel: "system", category: "payment",
    action: succeeded ? "payment_captured" : "payment_failed",
    target: { type: "order", id: payment.order_id }, details: { providerPaymentId: entity.id },
  });
  return c.json({ received: true });
});

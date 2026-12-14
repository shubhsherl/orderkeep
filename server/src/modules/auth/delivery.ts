// Sends a sign-in code over the customer's chosen channel and records the
// outcome in `notification_log`. Ported from linekeep's
// `modules/web-auth/delivery.ts`, but logging to the `notification_log`
// table orderkeep's schema already has, rather than `console.log`.
import type { Bindings } from "../../types";
import type { SettingsSnapshot } from "../../settings/service";
import { whatsappConfig, whatsappOtpTemplate } from "../../settings/service";
import { sendTemplate, WhatsAppSendError } from "../../whatsapp/cloud";
import type { SignInCustomer } from "./repository";

type Reason = "not_configured" | "no_phone" | "no_template" | "rejected" | "unreachable";

async function logOutcome(
  db: D1Database,
  customerId: string,
  channel: "email" | "whatsapp",
  reason: Reason | null,
): Promise<void> {
  await db.prepare(
    "INSERT INTO notification_log (id, customer_id, channel, event, status, error) VALUES (?, ?, ?, 'signin_code', ?, ?)",
  ).bind(`ntf_${crypto.randomUUID()}`, customerId, channel, reason === null ? "sent" : "failed", reason).run();
}

/**
 * Email delivery has no transport yet (Phase 6 wires an email provider) — this always degrades to
 * "not_configured" rather than crashing, the same way `whatsapp` degrades below until its credentials and
 * template are set. `usableAuthMethods` keeps "email" out of what a customer is offered until this changes.
 */
export async function deliverEmailCode(env: Bindings, customerId: string, _to: string, _code: string): Promise<void> {
  await logOutcome(env.DB, customerId, "email", "not_configured");
}

/** Sends the code through the administrator's chosen approved WhatsApp authentication template. */
export async function deliverWhatsAppCode(
  env: Bindings, snapshot: SettingsSnapshot, customer: SignInCustomer, code: string,
): Promise<void> {
  const config = whatsappConfig(env, snapshot);
  const template = whatsappOtpTemplate(env, snapshot);
  if (!config) return logOutcome(env.DB, customer.id, "whatsapp", "not_configured");
  if (!template) return logOutcome(env.DB, customer.id, "whatsapp", "no_template");
  const to = customer.phone?.replace(/\D/g, "");
  if (!to) return logOutcome(env.DB, customer.id, "whatsapp", "no_phone");
  try {
    await sendTemplate(config, to, {
      name: template.name, language: template.language, bodyParams: [code],
      ...(template.buttonCode ? { buttonCode: code } : {}),
    });
    await logOutcome(env.DB, customer.id, "whatsapp", null);
  } catch (error) {
    await logOutcome(env.DB, customer.id, "whatsapp", error instanceof WhatsAppSendError && !error.retryable ? "rejected" : "unreachable");
  }
}

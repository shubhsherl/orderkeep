// Minimal WhatsApp Cloud API client: template sends only. Ported down from
// linekeep's `whatsapp/cloud.ts` (which also handles free-form chat, inbound
// webhooks and media) — orderkeep only ever sends admin-approved templates
// (OTP, order-status updates), never free-form chat, so the rest doesn't
// apply here.
import type { WhatsAppConfig } from "../settings/service";

/** Meta rejected or could not process the request. `retryable` is true for transport and 5xx/429 failures. */
export class WhatsAppSendError extends Error {
  constructor(readonly status: number, readonly code: number | null, readonly retryable: boolean) {
    super(`WhatsApp API error ${status}${code === null ? "" : ` (${code})`}`);
  }
}

/** Thrown instead of attempting a send when WhatsApp is not configured for this deployment. */
export class WhatsAppUnavailableError extends Error {}

export interface TemplateMessage {
  name: string;
  language: string;
  /** Body parameters, in order. An authentication template takes exactly one: the code. */
  bodyParams: string[];
  /** Present when the approved template has a "Copy code"/URL button that also needs the code. */
  buttonCode?: string;
}

function templateBody(message: TemplateMessage) {
  const components: object[] = [];
  if (message.bodyParams.length > 0) {
    components.push({ type: "body", parameters: message.bodyParams.map((value) => ({ type: "text", text: value })) });
  }
  if (message.buttonCode !== undefined) {
    components.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: message.buttonCode }] });
  }
  return {
    type: "template",
    template: { name: message.name, language: { code: message.language }, ...(components.length > 0 ? { components } : {}) },
  };
}

/** Sends one template message and returns Meta's message id. `to` is digits only, with country code. */
export async function sendTemplate(config: WhatsAppConfig, to: string, message: TemplateMessage): Promise<string> {
  const body = { messaging_product: "whatsapp", recipient_type: "individual", to, ...templateBody(message) };
  let response: Response;
  try {
    response = await fetch(`https://graph.facebook.com/${config.version}/${config.phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new WhatsAppSendError(0, null, true);
  }
  const parsed = await response.json().catch(() => null) as
    { messages?: { id?: unknown }[]; error?: { code?: unknown } } | null;
  const id = parsed?.messages?.[0]?.id;
  if (response.ok && typeof id === "string" && id.length > 0 && id.length <= 256) return id;
  const code = typeof parsed?.error?.code === "number" ? parsed.error.code : null;
  throw new WhatsAppSendError(response.status, code, response.status >= 500 || response.status === 429);
}

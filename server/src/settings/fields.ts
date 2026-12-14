// Dashboard-managed configuration kept in `app_settings`, ported from
// linekeep's `settings/fields.ts`. The invite-only switch, the WhatsApp
// credentials needed to deliver sign-in codes, and the Razorpay credentials
// checkout needs to start a payment and verify its webhook.
export const sections = ["features", "whatsapp", "payments"] as const;
export type Section = (typeof sections)[number];

/** A dashboard-managed value. `env` is the deployment variable it falls back to when nothing is stored yet. */
export interface Field {
  readonly key: string;
  readonly section: Section;
  readonly name: string;
  readonly env: string;
  readonly secret: boolean;
  /** Canonical stored text, or null when the text is not acceptable. */
  readonly normalize: (raw: string) => string | null;
}

const bool = (raw: string): string | null => (raw === "true" || raw === "false" ? raw : null);
const text = (pattern: RegExp, max: number) => (raw: string): string | null => {
  const value = raw.trim();
  return value.length > 0 && value.length <= max && pattern.test(value) ? value : null;
};
const secretText = (min: number, max: number) => (raw: string): string | null => {
  const value = raw.trim();
  return value.length >= min && value.length <= max ? value : null;
};

export interface OtpTemplate {
  name: string;
  language: string;
  buttonCode: boolean;
}

/** Canonical JSON text for `whatsapp.otpTemplate`, or null if `raw` is not a well-formed template descriptor. */
function otpTemplateText(raw: string): string | null {
  const parsed = parseOtpTemplate(raw);
  return parsed ? JSON.stringify(parsed) : null;
}

/** Parses either a stored `whatsapp.otpTemplate` value or a freshly-submitted one; null when malformed. */
export function parseOtpTemplate(raw: string): OtpTemplate | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { name, language, buttonCode } = value as Record<string, unknown>;
  if (typeof name !== "string" || !/^[a-z0-9_]{1,512}$/.test(name)) return null;
  if (typeof language !== "string" || !/^[a-z]{2,3}(?:_[A-Za-z]{2,4})?$/.test(language)) return null;
  if (buttonCode !== undefined && typeof buttonCode !== "boolean") return null;
  return { name, language, buttonCode: buttonCode === true };
}

export const fields: readonly Field[] = [
  {
    key: "features.inviteOnly", section: "features", name: "Invite-only storefront",
    env: "DEFAULT_INVITE_ONLY", secret: false, normalize: bool,
  },
  {
    key: "whatsapp.token", section: "whatsapp", name: "WhatsApp Cloud API access token",
    env: "WHATSAPP_TOKEN", secret: true, normalize: secretText(10, 4096),
  },
  {
    key: "whatsapp.phoneNumberId", section: "whatsapp", name: "WhatsApp phone number ID",
    env: "WHATSAPP_PHONE_NUMBER_ID", secret: false, normalize: text(/^\d{5,32}$/, 32),
  },
  {
    key: "whatsapp.wabaId", section: "whatsapp", name: "WhatsApp Business Account ID",
    env: "WHATSAPP_WABA_ID", secret: false, normalize: text(/^\d{5,32}$/, 32),
  },
  {
    key: "whatsapp.graphVersion", section: "whatsapp", name: "Graph API version",
    env: "WHATSAPP_GRAPH_VERSION", secret: false, normalize: text(/^v\d+\.\d+$/, 16),
  },
  {
    // JSON: { "name": "<approved template name>", "language": "<locale, e.g. en_US>", "buttonCode": true|false }.
    // An authentication template takes exactly one body parameter (the code) and optionally a
    // "Copy code"/URL button that also needs it — nothing else to configure.
    key: "whatsapp.otpTemplate", section: "whatsapp", name: "Sign-in code WhatsApp template",
    env: "WHATSAPP_OTP_TEMPLATE", secret: false, normalize: otpTemplateText,
  },
  {
    // Not marked secret: Razorpay's key ID is sent to the client as-is to open the checkout widget: it
    // authenticates the storefront, not a request, and carries no spending power by itself.
    key: "razorpay.keyId", section: "payments", name: "Razorpay key ID",
    env: "RAZORPAY_KEY_ID", secret: false, normalize: secretText(4, 128),
  },
  {
    key: "razorpay.keySecret", section: "payments", name: "Razorpay key secret",
    env: "RAZORPAY_KEY_SECRET", secret: true, normalize: secretText(10, 256),
  },
  {
    // Signs webhook deliveries; distinct from the key secret above, set separately in Razorpay's
    // dashboard. Checkout works without this configured — settlement confirmation does not.
    key: "razorpay.webhookSecret", section: "payments", name: "Razorpay webhook secret",
    env: "RAZORPAY_WEBHOOK_SECRET", secret: true, normalize: secretText(10, 256),
  },
  {
    key: "razorpay.currency", section: "payments", name: "Checkout currency (ISO 4217)",
    env: "RAZORPAY_CURRENCY", secret: false, normalize: text(/^[A-Z]{3}$/, 3),
  },
] as const;

export function fieldByKey(key: string): Field | undefined {
  return fields.find((field) => field.key === key);
}

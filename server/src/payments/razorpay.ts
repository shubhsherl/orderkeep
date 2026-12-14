// Default/example `PaymentProvider` implementation (see `provider.ts`). Orders API only — no SDK, same
// `fetch`-with-Basic-auth approach as `whatsapp/cloud.ts` uses for Meta's Graph API.
import { constantTimeEqual } from "../security/crypto";
import type { CheckoutOrder, PaymentProvider } from "./provider";

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  /** Null until an administrator has pasted the webhook's own signing secret from the Razorpay dashboard. */
  webhookSecret: string | null;
  currency: string;
}

/** Razorpay rejected the request, or it could not be reached at all (`status === 0`). */
export class RazorpayError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

/**
 * True when `signature` is the HMAC-SHA256 of the *raw* request body under the deployment's Razorpay
 * webhook secret (a value distinct from the API key secret, set separately in the Razorpay dashboard's
 * webhook configuration). The caller must pass the exact bytes Razorpay signed — read the body as text
 * before any JSON parsing, never a re-serialized object.
 */
export async function verifyRazorpayWebhookSignature(rawBody: string, signature: string, webhookSecret: string): Promise<boolean> {
  return constantTimeEqual(await hmacHex(webhookSecret, rawBody), signature);
}

export function createRazorpayProvider(config: RazorpayConfig): PaymentProvider {
  return {
    name: "razorpay",
    async createOrder({ amountCents, receipt }): Promise<CheckoutOrder> {
      let response: Response;
      try {
        response = await fetch("https://api.razorpay.com/v1/orders", {
          method: "POST",
          headers: {
            Authorization: `Basic ${btoa(`${config.keyId}:${config.keySecret}`)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ amount: amountCents, currency: config.currency, receipt }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new RazorpayError(0, "Could not reach Razorpay");
      }
      const parsed = await response.json().catch(() => null) as { id?: unknown; error?: { description?: unknown } } | null;
      if (!response.ok || typeof parsed?.id !== "string" || parsed.id.length === 0) {
        const description = typeof parsed?.error?.description === "string" ? parsed.error.description : "Razorpay order creation failed";
        throw new RazorpayError(response.status, description);
      }
      return {
        providerRef: parsed.id,
        checkout: { keyId: config.keyId, razorpayOrderId: parsed.id, amountCents, currency: config.currency },
      };
    },
  };
}

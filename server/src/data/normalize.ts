import { z } from "zod";

const emailSchema = z.string().trim().max(254).pipe(z.email()).transform((value) => value.toLowerCase());

/** Trimmed, validated, lower-cased; null when not a well-formed address. */
export function normalizeEmail(value: string): string | null {
  const parsed = emailSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The last 10 digits of any reasonably-written phone number. Deliberately
 * assumes no country code or default dialing prefix — every self-hoster's
 * customers live in a different country, so the same key is derived from
 * both the admin-entered `customers.phone` value and whatever a distributor
 * types to sign in; formatting differences (+<code>, spaces, a leading 0)
 * never block a match. Null when fewer than 10 digits remain.
 */
export function phoneKey(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

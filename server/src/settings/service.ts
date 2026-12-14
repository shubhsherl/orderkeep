import type { Bindings } from "../types";
import { fieldByKey, fields, parseOtpTemplate, type OtpTemplate } from "./fields";
import { createSettingsStore, type LoadedSetting, type SettingChange } from "./store";

export interface SettingsSnapshot {
  /** Decrypted database values by key. */
  values: ReadonlyMap<string, LoadedSetting>;
}

const ttlMs = 15_000;

// Per isolate. A write through this module drops the cached entry, so the isolate that handled it sees the
// change at once; other isolates catch up within the TTL.
const cache = new WeakMap<D1Database, { expires: number; snapshot: Promise<SettingsSnapshot> }>();

export function invalidateSettings(db: D1Database): void {
  cache.delete(db);
}

/** The database settings, from a ~15s per-isolate cache. */
export function loadSettings(env: Bindings): Promise<SettingsSnapshot> {
  const cached = cache.get(env.DB);
  if (cached && cached.expires > Date.now()) return cached.snapshot;
  const snapshot = createSettingsStore(env.DB, env.TOKEN_HASH_SECRET).loadAll().then((values) => ({ values }));
  snapshot.catch(() => {
    if (cache.get(env.DB)?.snapshot === snapshot) cache.delete(env.DB);
  });
  cache.set(env.DB, { expires: Date.now() + ttlMs, snapshot });
  return snapshot;
}

export async function saveSettings(env: Bindings, changes: SettingChange[]): Promise<void> {
  await createSettingsStore(env.DB, env.TOKEN_HASH_SECRET).save(changes);
  invalidateSettings(env.DB);
}

/** A stored value's plain text, falling back to the field's own deployment variable when nothing is stored. */
function resolve(env: Bindings, snapshot: SettingsSnapshot, key: string): string | undefined {
  const stored = snapshot.values.get(key)?.value;
  if (stored !== undefined) return stored;
  const field = fieldByKey(key);
  return field ? (env as unknown as Record<string, string | undefined>)[field.env] : undefined;
}

/** Default true (invite-only) unless an administrator has explicitly turned it off. */
export function inviteOnlyEnabled(env: Bindings, snapshot: SettingsSnapshot): boolean {
  return resolve(env, snapshot, "features.inviteOnly") !== "false";
}

export interface WhatsAppConfig {
  token: string;
  phoneNumberId: string;
  version: string;
  wabaId: string | null;
}

/** Null until an administrator (or the deployment's own env vars) has supplied a usable token + phone number. */
export function whatsappConfig(env: Bindings, snapshot: SettingsSnapshot): WhatsAppConfig | null {
  const token = resolve(env, snapshot, "whatsapp.token")?.trim();
  const phoneNumberId = resolve(env, snapshot, "whatsapp.phoneNumberId")?.trim();
  if (!token || !phoneNumberId || !/^\d{5,32}$/.test(phoneNumberId)) return null;
  const version = resolve(env, snapshot, "whatsapp.graphVersion")?.trim() || "v23.0";
  const wabaId = resolve(env, snapshot, "whatsapp.wabaId")?.trim();
  return /^v\d+\.\d+$/.test(version)
    ? { token, phoneNumberId, version, wabaId: wabaId && /^\d{5,32}$/.test(wabaId) ? wabaId : null }
    : null;
}

/** The approved WhatsApp template an administrator has selected for sign-in codes; null until one is set. */
export function whatsappOtpTemplate(env: Bindings, snapshot: SettingsSnapshot): OtpTemplate | null {
  const raw = resolve(env, snapshot, "whatsapp.otpTemplate");
  return raw ? parseOtpTemplate(raw) : null;
}

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string | null;
  currency: string;
}

/** Null until an administrator (or deployment env vars) has supplied a key ID and secret. Checkout is
 *  refused, not crashed, while this is null — see `modules/orders/routes.ts`. */
export function razorpayConfig(env: Bindings, snapshot: SettingsSnapshot): RazorpayConfig | null {
  const keyId = resolve(env, snapshot, "razorpay.keyId")?.trim();
  const keySecret = resolve(env, snapshot, "razorpay.keySecret")?.trim();
  if (!keyId || !keySecret) return null;
  const webhookSecret = resolve(env, snapshot, "razorpay.webhookSecret")?.trim();
  const currency = resolve(env, snapshot, "razorpay.currency")?.trim();
  return {
    keyId, keySecret,
    webhookSecret: webhookSecret && webhookSecret.length > 0 ? webhookSecret : null,
    currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : "INR",
  };
}

/** Dotted names of valid deployment values that are not yet in the database — surfaced so an admin can "import" them. */
export function importableFields(env: Bindings, snapshot: SettingsSnapshot): { key: string; value: string; secret: boolean }[] {
  const found: { key: string; value: string; secret: boolean }[] = [];
  for (const field of fields) {
    if (snapshot.values.has(field.key)) continue;
    const raw = (env as unknown as Record<string, string | undefined>)[field.env]?.trim();
    if (!raw) continue;
    const value = field.normalize(raw);
    if (value !== null) found.push({ key: field.key, value, secret: field.secret });
  }
  return found;
}

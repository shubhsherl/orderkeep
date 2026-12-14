// Customer sign-in data access, ported from linekeep's `data/web-auth.ts`
// and adapted to orderkeep's schema: epoch-second integer timestamps (not
// ISO strings), a single absolute session expiry (no idle-sliding window —
// a distributor's cart session doesn't need it), and `customer_id` nullable
// on login codes so an unmatched identifier can still get a decoy row.
import { authCrypto, type AuthCrypto } from "../../security/crypto";

export const LOGIN_CODE_TTL_SECONDS = 10 * 60;
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
export const LOGIN_RESEND_COOLDOWN_SECONDS = 30;
export const LOGIN_REQUESTS_PER_IDENTIFIER_PER_HOUR = 5;
export const LOGIN_REQUESTS_PER_IP_PER_HOUR = 30;
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
const HOUR_SECONDS = 60 * 60;

export type SignInMethod = "email" | "whatsapp";
export type SignInIdentifier = { method: "email"; email: string } | { method: "whatsapp"; phoneKey: string };

export interface SignInCustomer {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
}

export interface CustomerSession {
  id: string;
  customer: SignInCustomer;
  expiresAt: number;
}

export type RateVerdict = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface LoginCodeAttempt {
  id: string;
  customerId: string | null;
  codeHash: string;
}

export interface InviteRedemption {
  session: { token: string; expiresAt: number };
  customer: SignInCustomer;
}

export interface AuthRepository {
  /** The one active customer behind an identifier; null when there is none, or (defensively) more than one. */
  findCustomer(identifier: SignInIdentifier): Promise<SignInCustomer | null>;
  /** Counts one request against `key`; refuses once more than `limit` fall inside the trailing hour. */
  hit(key: string, limit: number): Promise<RateVerdict>;
  /** Seconds left of the resend cooldown for `key`, or 0. */
  cooldownSeconds(key: string): Promise<number>;
  /** Replaces the active code for the identifier. A null `customerId` stores a decoy that can never be redeemed. */
  storeCode(code: { id: string; identifierKey: string; customerId: string | null; method: SignInMethod; codeHash: string }): Promise<void>;
  /** Spends one of the active code's attempts and returns it; null when there is none live, or it's for another method. */
  takeAttempt(identifierKey: string, method: SignInMethod): Promise<LoginCodeAttempt | null>;
  /** Marks the code used. False when somebody else already did. */
  redeemCode(id: string): Promise<boolean>;
  createSession(customerId: string): Promise<{ token: string; expiresAt: number }>;
  /** The live session for a cookie value; null when unknown, expired, or the customer is no longer active. */
  authenticate(token: string): Promise<CustomerSession | null>;
  endSession(token: string): Promise<void>;
  /** Activates the customer behind a one-use invite/recovery code and signs them in. Null if it can't be redeemed. */
  redeemInvite(code: string): Promise<InviteRedemption | null>;
  /** Drops expired sessions, codes and counters older than a day. */
  purge(): Promise<void>;
}

interface CustomerRow {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
}

function toCustomer(row: CustomerRow): SignInCustomer {
  return { id: row.id, name: row.name, phone: row.phone, email: row.email };
}

export function createAuthRepository(
  db: D1Database,
  tokenHashSecret: string | undefined,
  now: () => number = () => Math.floor(Date.now() / 1000),
): AuthRepository {
  const keys: AuthCrypto = authCrypto(tokenHashSecret);

  async function createSessionFor(customerId: string): Promise<{ token: string; expiresAt: number }> {
    const token = `oks_${keys.token()}`;
    const at = now();
    const expiresAt = at + SESSION_TTL_SECONDS;
    await db.prepare(
      "INSERT INTO customer_sessions (id, customer_id, session_hash, expires_at) VALUES (?, ?, ?, ?)",
    ).bind(`okss_${crypto.randomUUID()}`, customerId, await keys.mac("session", token), expiresAt).run();
    return { token, expiresAt };
  }

  return {
    async findCustomer(identifier) {
      const rows = identifier.method === "email"
        ? await db
          .prepare("SELECT id, name, phone, email FROM customers WHERE lower(email) = ? AND status = 'active' LIMIT 2")
          .bind(identifier.email)
          .all<CustomerRow>()
        : await db
          .prepare(
            `SELECT id, name, phone, email FROM customers
             WHERE status = 'active' AND phone IS NOT NULL
               AND substr(replace(replace(replace(phone, '+', ''), ' ', ''), '-', ''), -10) = ? LIMIT 2`,
          )
          .bind(identifier.phoneKey)
          .all<CustomerRow>();
      const [row] = rows.results;
      return row && rows.results.length === 1 ? toCustomer(row) : null;
    },

    async hit(key, limit) {
      const at = now();
      const row = await db.prepare(
        `INSERT INTO rate_counters (key, window_start, count, last_at) VALUES (?1, ?2, 1, ?2)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
           window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END,
           last_at = ?2
         RETURNING count, window_start`,
      ).bind(key, at, at - HOUR_SECONDS).first<{ count: number; window_start: number }>();
      if (!row || row.count <= limit) return { allowed: true };
      return { allowed: false, retryAfterSeconds: Math.max(1, row.window_start + HOUR_SECONDS - at) };
    },

    async cooldownSeconds(key) {
      const row = await db.prepare("SELECT last_at FROM rate_counters WHERE key = ?").bind(key).first<{ last_at: number }>();
      if (!row) return 0;
      return Math.max(0, row.last_at + LOGIN_RESEND_COOLDOWN_SECONDS - now());
    },

    async storeCode(code) {
      const at = now();
      await db.batch([
        db.prepare("UPDATE customer_login_codes SET redeemed_at = ? WHERE identifier_key = ? AND redeemed_at IS NULL")
          .bind(at, code.identifierKey),
        db.prepare(
          `INSERT INTO customer_login_codes (id, identifier_key, customer_id, method, code_hash, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(code.id, code.identifierKey, code.customerId, code.method, code.codeHash, at + LOGIN_CODE_TTL_SECONDS),
      ]);
    },

    async takeAttempt(identifierKey, method) {
      // One statement picks the newest live code and spends an attempt on it, so parallel guesses can't exceed
      // the limit.
      const row = await db.prepare(
        `UPDATE customer_login_codes SET attempts = attempts + 1
         WHERE id = (SELECT id FROM customer_login_codes WHERE identifier_key = ?1 AND method = ?4
             AND redeemed_at IS NULL AND expires_at > ?2 AND attempts < ?3 ORDER BY created_at DESC, id DESC LIMIT 1)
           AND redeemed_at IS NULL AND attempts < ?3
         RETURNING id, customer_id, code_hash`,
      ).bind(identifierKey, now(), LOGIN_CODE_MAX_ATTEMPTS, method).first<{ id: string; customer_id: string | null; code_hash: string }>();
      return row ? { id: row.id, customerId: row.customer_id, codeHash: row.code_hash } : null;
    },

    async redeemCode(id) {
      const row = await db
        .prepare("UPDATE customer_login_codes SET redeemed_at = ? WHERE id = ? AND redeemed_at IS NULL RETURNING id")
        .bind(now(), id)
        .first();
      return row !== null;
    },

    async createSession(customerId) {
      const token = `oks_${keys.token()}`;
      const at = now();
      const expiresAt = at + SESSION_TTL_SECONDS;
      await db.prepare(
        "INSERT INTO customer_sessions (id, customer_id, session_hash, expires_at) VALUES (?, ?, ?, ?)",
      ).bind(`okss_${crypto.randomUUID()}`, customerId, await keys.mac("session", token), expiresAt).run();
      return { token, expiresAt };
    },

    async authenticate(token) {
      const row = await db.prepare(
        `SELECT s.id, c.id AS customer_id, c.name, c.phone, c.email, s.expires_at
         FROM customer_sessions s JOIN customers c ON c.id = s.customer_id
         WHERE s.session_hash = ? AND s.expires_at > ? AND c.status = 'active'`,
      ).bind(await keys.mac("session", token), now()).first<CustomerRow & { id: string; customer_id: string; expires_at: number }>();
      if (!row) return null;
      return { id: row.id, customer: toCustomer({ id: row.customer_id, name: row.name, phone: row.phone, email: row.email }), expiresAt: row.expires_at };
    },

    async endSession(token) {
      await db.prepare("DELETE FROM customer_sessions WHERE session_hash = ?").bind(await keys.mac("session", token)).run();
    },

    async redeemInvite(code) {
      const at = now();
      const hash = await keys.mac("invite", code);
      const redeemed = await db.prepare(
        `UPDATE invite_codes SET redeemed_at = ?2
         WHERE code_hash = ?1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
         RETURNING customer_id`,
      ).bind(hash, at).first<{ customer_id: string }>();
      if (!redeemed) return null;
      // First-ever acceptance activates the customer; a later 'recover' invite on an already-active
      // customer just signs them back in without re-running activation.
      const customer = await db.prepare(
        `UPDATE customers SET status = 'active', invite_only_accepted_at = COALESCE(invite_only_accepted_at, ?2)
         WHERE id = ?1 RETURNING id, name, phone, email`,
      ).bind(redeemed.customer_id, at).first<CustomerRow>();
      if (!customer) return null;
      const session = await createSessionFor(customer.id);
      return { session, customer: toCustomer(customer) };
    },

    async purge() {
      const at = now();
      const day = at - 24 * HOUR_SECONDS;
      await db.batch([
        db.prepare("DELETE FROM customer_sessions WHERE expires_at < ?").bind(at),
        db.prepare("DELETE FROM customer_login_codes WHERE expires_at < ?").bind(day),
        db.prepare("DELETE FROM rate_counters WHERE window_start < ?").bind(day),
      ]);
    },
  };
}

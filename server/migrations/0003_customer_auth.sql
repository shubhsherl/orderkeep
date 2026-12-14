-- Customer sign-in (Phase 1: ported from linekeep's employee-web OTP auth).
-- Recreates customer_login_codes: nothing has shipped to production yet, so
-- widening it here (rather than layering a fourth migration later) is safe.
--
-- identifier_key ties a code to the *normalized* email/phone it was requested
-- for, not directly to a customer row. customer_id is nullable so a request
-- for an unknown or inactive identifier can still store a decoy row (an
-- unredeemable code with customer_id = NULL) and do the same work — same
-- counters touched, same INSERT, same response — as a request that matched a
-- real customer. Without the decoy, an attacker could tell a registered
-- email/phone from an unregistered one purely by response timing/shape.
DROP TABLE customer_login_codes;

CREATE TABLE customer_login_codes (
  id TEXT PRIMARY KEY,
  identifier_key TEXT NOT NULL,
  customer_id TEXT REFERENCES customers(id),
  method TEXT NOT NULL CHECK (method IN ('email', 'whatsapp')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_customer_login_codes_identifier ON customer_login_codes(identifier_key);

-- Generic sliding-hour rate limiter, shared by every counter the auth module
-- needs (per-IP request rate, per-identifier request rate, resend cooldown).
CREATE TABLE rate_counters (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);

-- 0002_order_integrity — close two gaps flagged before any checkout code
-- exists, both cheap to add now and expensive to retrofit once real orders
-- exist.
--
-- idempotency_key: client-supplied, unique. A retried checkout request (flaky
-- mobile network, the PWA's expected environment) must not create a second
-- order. NULL for admin-created orders, which have no client retry to guard
-- against.
--
-- settlement_token: server-generated per settlement attempt. A duplicate or
-- replayed payment webhook for the same order must not double-process it.
-- The handler claims settlement by atomically writing this token inside the
-- same D1 batch that marks the order paid; a second delivery of the same
-- webhook event finds the token already set and no-ops. (Pattern: D1 has no
-- row-level locks like Postgres `SELECT ... FOR UPDATE`, so atomicity comes
-- from a single-batch conditional write instead — see
-- github.com/ddyy/minshop migrations/0020_order_settlement_claim.sql for a
-- working reference of this exact technique on D1.)

ALTER TABLE orders ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX idx_orders_idempotency_key ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE orders ADD COLUMN settlement_token TEXT;

ALTER TABLE payments ADD COLUMN refunded_amount_cents INTEGER NOT NULL DEFAULT 0;

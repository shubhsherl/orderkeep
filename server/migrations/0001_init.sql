-- Core commerce schema. See docs/PLAN.md for the model this implements.

CREATE TABLE price_tiers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  combination TEXT,
  packing TEXT,
  mrp_cents INTEGER,
  base_rate_cents INTEGER NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE price_tier_products (
  price_tier_id TEXT NOT NULL REFERENCES price_tiers(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  rate_cents INTEGER NOT NULL,
  PRIMARY KEY (price_tier_id, product_id)
);

CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT UNIQUE,
  email TEXT UNIQUE,
  gstin TEXT,
  price_tier_id TEXT REFERENCES price_tiers(id),
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'suspended')),
  invite_only_accepted_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE invite_codes (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  code_hash TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'enroll' CHECK (purpose IN ('enroll', 'recover')),
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_invite_codes_customer ON invite_codes(customer_id);

CREATE TABLE customer_sessions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  session_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE customer_login_codes (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  method TEXT NOT NULL CHECK (method IN ('email', 'whatsapp')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  status TEXT NOT NULL DEFAULT 'placed'
    CHECK (status IN ('placed', 'confirmed', 'packed', 'shipped', 'delivered', 'rejected', 'on_hold')),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('online', 'credit')),
  payment_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (payment_status IN ('pending', 'paid', 'credit', 'failed', 'refunded')),
  total_cents INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'customer' CHECK (created_by IN ('customer', 'admin')),
  notes TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_orders_customer ON orders(customer_id);

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  quantity INTEGER NOT NULL,
  rate_cents INTEGER NOT NULL
);
CREATE INDEX idx_order_items_order ON order_items(order_id);

CREATE TABLE order_status_history (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  status TEXT NOT NULL,
  note TEXT,
  changed_by TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_order_status_history_order ON order_status_history(order_id);

CREATE TABLE order_documents (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  type TEXT NOT NULL, -- free text; presets in UI only (invoice, eway_bill, transport_receipt, other)
  r2_key TEXT NOT NULL,
  uploaded_by TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_order_documents_order ON order_documents(order_id);

CREATE TABLE price_negotiation_requests (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  items_json TEXT NOT NULL, -- [{productId, quantity, note}]
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  resulting_order_id TEXT REFERENCES orders(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_negotiation_requests_customer ON price_negotiation_requests(customer_id);

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  provider TEXT NOT NULL, -- e.g. 'razorpay', 'credit'
  provider_ref TEXT,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'succeeded', 'failed', 'refunded')),
  amount_cents INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_payments_order ON payments(order_id);

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT, -- plaintext JSON for non-secrets; ciphertext for secrets (see settings module)
  is_secret INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE notification_log (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(id),
  customer_id TEXT REFERENCES customers(id),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'whatsapp', 'push')),
  event TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE activity_log (
  id TEXT PRIMARY KEY,
  occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('customer', 'admin', 'system')),
  actor_id TEXT,
  actor_name TEXT,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  target_label TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('storefront', 'admin', 'system')),
  details TEXT -- small flat JSON
);
CREATE INDEX idx_activity_log_occurred ON activity_log(occurred_at);

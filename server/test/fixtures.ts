// Minimal row-builders for integration tests. Each accepts overrides and
// fills in a unique id/name so unrelated tests never collide, per the
// Workers Vitest integration's "unique IDs per test" isolation guidance.
import { authCrypto } from "../src/security/crypto";

let counter = 0;
function uniqueId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now()}-${counter}`;
}

export async function insertPriceTier(
  db: D1Database,
  overrides: Partial<{ id: string; name: string }> = {},
): Promise<string> {
  const id = overrides.id ?? uniqueId("tier");
  await db
    .prepare("INSERT INTO price_tiers (id, name) VALUES (?, ?)")
    .bind(id, overrides.name ?? "Tier A")
    .run();
  return id;
}

export async function insertProduct(
  db: D1Database,
  overrides: Partial<{
    id: string;
    name: string;
    mrpCents: number | null;
    baseRateCents: number;
    isActive: number;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? uniqueId("product");
  await db
    .prepare(
      "INSERT INTO products (id, name, mrp_cents, base_rate_cents, is_active) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      overrides.name ?? "Product",
      overrides.mrpCents ?? null,
      overrides.baseRateCents ?? 100,
      overrides.isActive ?? 1,
    )
    .run();
  return id;
}

export async function insertCustomer(
  db: D1Database,
  overrides: Partial<{
    id: string;
    name: string;
    phone: string;
    email: string;
    status: string;
    priceTierId: string | null;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? uniqueId("customer");
  await db
    .prepare(
      "INSERT INTO customers (id, name, phone, email, status, price_tier_id) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      overrides.name ?? "Customer",
      overrides.phone ?? `${id}-phone`,
      overrides.email ?? `${id}@example.com`,
      overrides.status ?? "active",
      overrides.priceTierId ?? null,
    )
    .run();
  return id;
}

export async function insertOrder(
  db: D1Database,
  overrides: Partial<{
    id: string;
    status: string;
    paymentMode: string;
    paymentStatus: string;
    totalCents: number;
    createdBy: string;
    idempotencyKey: string | null;
  }> & { customerId: string },
): Promise<string> {
  const id = overrides.id ?? uniqueId("order");
  await db
    .prepare(
      `INSERT INTO orders
         (id, customer_id, status, payment_mode, payment_status, total_cents, created_by, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      overrides.customerId,
      overrides.status ?? "placed",
      overrides.paymentMode ?? "online",
      overrides.paymentStatus ?? "pending",
      overrides.totalCents ?? 1000,
      overrides.createdBy ?? "customer",
      overrides.idempotencyKey ?? null,
    )
    .run();
  return id;
}

export async function insertNegotiation(
  db: D1Database,
  overrides: Partial<{
    id: string;
    items: Array<{ productId: string; quantity: number; note?: string | null }>;
    status: string;
    resultingOrderId: string | null;
  }> & { customerId: string },
): Promise<string> {
  const id = overrides.id ?? uniqueId("negotiation");
  await db
    .prepare(
      "INSERT INTO price_negotiation_requests (id, customer_id, items_json, status, resulting_order_id) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      overrides.customerId,
      JSON.stringify(overrides.items ?? [{ productId: "product-1", quantity: 1, note: null }]),
      overrides.status ?? "pending",
      overrides.resultingOrderId ?? null,
    )
    .run();
  return id;
}

/** Inserts an invite code row whose `code_hash` matches `code` under `tokenHashSecret` — the plaintext code
 *  is only ever held by the test and the (fictional) delivered message, never stored. */
export async function insertInviteCode(
  db: D1Database,
  tokenHashSecret: string,
  overrides: Partial<{
    id: string;
    code: string;
    purpose: string;
    expiresAt: number;
    redeemedAt: number | null;
    revokedAt: number | null;
  }> & { customerId: string },
): Promise<{ id: string; code: string }> {
  const id = overrides.id ?? uniqueId("invite");
  const code = overrides.code ?? crypto.randomUUID();
  const codeHash = await authCrypto(tokenHashSecret).mac("invite", code);
  await db
    .prepare(
      `INSERT INTO invite_codes (id, customer_id, code_hash, purpose, expires_at, redeemed_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      overrides.customerId,
      codeHash,
      overrides.purpose ?? "enroll",
      overrides.expiresAt ?? Math.floor(Date.now() / 1000) + 3600,
      overrides.redeemedAt ?? null,
      overrides.revokedAt ?? null,
    )
    .run();
  return { id, code };
}

export async function insertPayment(
  db: D1Database,
  overrides: Partial<{
    id: string;
    provider: string;
    providerRef: string | null;
    status: string;
    amountCents: number;
  }> & { orderId: string },
): Promise<string> {
  const id = overrides.id ?? uniqueId("payment");
  await db
    .prepare(
      "INSERT INTO payments (id, order_id, provider, provider_ref, status, amount_cents) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      overrides.orderId,
      overrides.provider ?? "razorpay",
      overrides.providerRef ?? null,
      overrides.status ?? "created",
      overrides.amountCents ?? 1000,
    )
    .run();
  return id;
}

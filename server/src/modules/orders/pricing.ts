// The signed-in customer's own price for a set of products — their price tier's override where one
// exists, the product's base rate otherwise. The same rule `modules/api/router.ts` applies to the
// catalog listing; checkout computes its total through this, never through a client-submitted price,
// so what a distributor is shown and what they are charged can never drift apart.
export interface PricedProduct {
  productId: string;
  name: string;
  rateCents: number;
  isActive: boolean;
}

export async function priceForCustomer(
  db: D1Database, customerId: string, productIds: readonly string[],
): Promise<Map<string, PricedProduct>> {
  if (productIds.length === 0) return new Map();
  const placeholders = productIds.map(() => "?").join(", ");
  const { results } = await db.prepare(
    `SELECT p.id, p.name, p.is_active, COALESCE(ptp.rate_cents, p.base_rate_cents) AS rate_cents
     FROM products p
     LEFT JOIN customers cu ON cu.id = ?1
     LEFT JOIN price_tier_products ptp ON ptp.price_tier_id = cu.price_tier_id AND ptp.product_id = p.id
     WHERE p.id IN (${placeholders})`,
  ).bind(customerId, ...productIds).all<{ id: string; name: string; is_active: number; rate_cents: number }>();
  return new Map(results.map((row) => [
    row.id,
    { productId: row.id, name: row.name, rateCents: row.rate_cents, isActive: row.is_active === 1 },
  ]));
}

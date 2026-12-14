import { Hono } from "hono";

import { onError } from "../../http/errors";
import { requireCustomer, type AuthEnv } from "../auth/session";
import { negotiationsRouter } from "../orders/negotiations";
import { ordersRouter } from "../orders/routes";

export const apiRouter = new Hono<AuthEnv>();
apiRouter.onError(onError);
apiRouter.route("/orders", ordersRouter);
apiRouter.route("/negotiations", negotiationsRouter);

// Invite-only: there is no public catalog. `rate_cents` is the signed-in customer's own price — their
// price tier's override where one exists, the product's base rate otherwise — never the raw base rate
// alongside a tier they don't hold, and never MRP presented as what they'll be charged.
apiRouter.get("/products", requireCustomer, async (c) => {
  const customer = c.get("customerSession").customer;
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.name, p.combination, p.packing, p.mrp_cents,
            COALESCE(ptp.rate_cents, p.base_rate_cents) AS rate_cents
     FROM products p
     LEFT JOIN customers cu ON cu.id = ?1
     LEFT JOIN price_tier_products ptp ON ptp.price_tier_id = cu.price_tier_id AND ptp.product_id = p.id
     WHERE p.is_active = 1
     ORDER BY p.name`,
  ).bind(customer.id).all();
  return c.json({ products: results });
});

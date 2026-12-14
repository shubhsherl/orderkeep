import { Hono } from "hono";

import { onError } from "../../http/errors";
import { requireAdminAccess, type AdminEnv } from "./access";
import { priceTiersRouter, productsRouter } from "./catalog";
import { customersRouter } from "./customers";
import { negotiationsRouter } from "./negotiations";
import { ordersRouter } from "./orders";

export const adminRouter = new Hono<AdminEnv>();
adminRouter.onError(onError);

adminRouter.use("*", requireAdminAccess);
adminRouter.route("/customers", customersRouter);
adminRouter.route("/price-tiers", priceTiersRouter);
adminRouter.route("/products", productsRouter);
adminRouter.route("/orders", ordersRouter);
adminRouter.route("/negotiations", negotiationsRouter);

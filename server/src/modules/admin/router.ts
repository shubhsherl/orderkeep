import { Hono } from "hono";

import { onError } from "../../http/errors";
import { requireAdminAccess, type AdminEnv } from "./access";
import { customersRouter } from "./customers";

export const adminRouter = new Hono<AdminEnv>();
adminRouter.onError(onError);

adminRouter.use("*", requireAdminAccess);
adminRouter.route("/customers", customersRouter);

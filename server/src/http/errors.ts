import type { ErrorHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";

/**
 * Shared by every independently-mountable sub-app (`apiRouter`, `adminRouter`, `customersRouter`, the
 * auth routes) as well as the top-level app, so each behaves the same whether it's composed under
 * `app` or exercised on its own (as the tests do). A failed `zod` schema becomes a 400 carrying the
 * issues that failed, same as an explicitly thrown `HTTPException`; anything else is an opaque 500 —
 * the response body never carries error internals or a stack trace.
 */
export const onError: ErrorHandler = (error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  if (error instanceof ZodError) {
    return c.json({
      error: {
        code: "invalid_input",
        message: "The request body is not valid",
        issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      },
    }, 400);
  }
  console.error(error);
  return c.json({ error: { code: "internal", message: "Something went wrong" } }, 500);
};

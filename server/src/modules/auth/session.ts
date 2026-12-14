// Cookie, CSRF and `requireCustomer` middleware, ported from linekeep's
// `modules/web-auth/session.ts` and adapted to Hono's `{ Bindings }`-only
// generic (orderkeep has no separate `AppBindings` wrapper yet).
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";

import type { Bindings } from "../../types";
import { createAuthRepository, SESSION_TTL_SECONDS, type AuthRepository, type CustomerSession } from "./repository";
import { authCrypto, constantTimeEqual, type AuthCrypto } from "../../security/crypto";

export const SESSION_COOKIE = "__Host-ok_session";
export const CSRF_HEADER = "X-Orderkeep-CSRF";

export type AuthEnv = { Bindings: Bindings; Variables: { customerSession: CustomerSession; customerToken: string } };

export function authRepository(env: Bindings): AuthRepository {
  return createAuthRepository(env.DB, env.TOKEN_HASH_SECRET);
}

export function authKeys(env: Bindings): AuthCrypto {
  return authCrypto(env.TOKEN_HASH_SECRET);
}

/** No `Domain` (host-only), `Path=/`, `HttpOnly`, `Secure`, `SameSite=Strict`. */
export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

export const clearedSessionCookie = `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;

const mutating = (method: string) => method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

/**
 * A browser states where a request comes from. A mutation that says it came from another origin or site is
 * refused; requests that say nothing (scripts, tests, native app clients) are left to the CSRF token check.
 */
export const refuseCrossSite: MiddlewareHandler<{ Bindings: Bindings }> = async (context, next) => {
  if (mutating(context.req.method)) {
    const origin = context.req.header("Origin");
    const site = context.req.header("Sec-Fetch-Site");
    if ((origin !== undefined && origin !== new URL(context.req.url).origin)
      || (site !== undefined && site !== "same-origin" && site !== "none")) {
      throw new HTTPException(403, { message: "This request did not come from the storefront app" });
    }
  }
  await next();
};

/**
 * Signs the request in as the customer behind the session cookie. Mutations also need the CSRF header, a
 * value derived from the cookie itself and handed to the storefront only at sign-in.
 */
export const requireCustomer: MiddlewareHandler<AuthEnv> = async (context, next) => {
  const token = getCookie(context, SESSION_COOKIE);
  const session = token ? await authRepository(context.env).authenticate(token) : null;
  if (!token || !session) {
    throw new HTTPException(401, { message: "Sign in again to continue" });
  }
  if (mutating(context.req.method)) {
    const sent = context.req.header(CSRF_HEADER);
    const expected = await authKeys(context.env).mac("csrf", token);
    if (sent === undefined || !constantTimeEqual(sent, expected)) {
      throw new HTTPException(403, { message: "The request was refused; reload and try again" });
    }
  }
  context.set("customerSession", session);
  context.set("customerToken", token);
  await next();
};

/** The body of a successful sign-in and of `GET /session`. */
export async function sessionBody(context: Context<AuthEnv>) {
  const { customer, expiresAt } = context.get("customerSession");
  return {
    customer: { id: customer.id, name: customer.name, phone: customer.phone, email: customer.email },
    csrfToken: await authKeys(context.env).mac("csrf", context.get("customerToken")),
    expiresAt,
  };
}

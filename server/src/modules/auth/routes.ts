// Mounted at /api/auth. Public: sign in by a one-time code (email or
// WhatsApp) or by redeeming an invite; then a signed-in customer's own
// session. Ported from linekeep's `modules/web-auth/index.ts`.
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { isLocalDevelopment } from "../admin/access";
import { recordActivity } from "../../activity/record";
import { normalizeEmail, phoneKey } from "../../data/normalize";
import { defer } from "../../http/defer";
import { onError } from "../../http/errors";

import { constantTimeEqual, type AuthCrypto } from "../../security/crypto";
import { loadSettings, whatsappConfig, type SettingsSnapshot } from "../../settings/service";
import type { Bindings } from "../../types";
import { deliverEmailCode, deliverWhatsAppCode } from "./delivery";
import {
  LOGIN_REQUESTS_PER_IDENTIFIER_PER_HOUR, LOGIN_REQUESTS_PER_IP_PER_HOUR, type SignInIdentifier,
} from "./repository";
import {
  authKeys, authRepository, clearedSessionCookie, CSRF_HEADER, refuseCrossSite, requireCustomer, sessionBody,
  sessionCookie, SESSION_COOKIE, type AuthEnv,
} from "./session";

const requestInput = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("email"), email: z.string().max(320) }),
  z.strictObject({ method: z.literal("whatsapp"), phone: z.string().max(64) }),
]);
const verifyInput = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("email"), email: z.string().max(320), code: z.string().max(64) }),
  z.strictObject({ method: z.literal("whatsapp"), phone: z.string().max(64), code: z.string().max(64) }),
]);
const redeemInput = z.strictObject({ code: z.string().min(1).max(256) });

interface ResolvedIdentifier {
  identifier: SignInIdentifier;
  /** Keyed hash of the identifier under its method's key: ties a code to the method+identifier it was issued for. */
  key: string;
}

/** Normalises what was typed; null when it is not well formed. */
async function resolveIdentifier(
  keys: AuthCrypto, input: { method: "email"; email: string } | { method: "whatsapp"; phone: string },
): Promise<ResolvedIdentifier | null> {
  if (input.method === "email") {
    const email = normalizeEmail(input.email);
    return email ? { identifier: { method: "email", email }, key: await keys.mac("email", email) } : null;
  }
  const key = phoneKey(input.phone);
  return key ? { identifier: { method: "whatsapp", phoneKey: key }, key: await keys.mac("phone", key) } : null;
}

const invalidCode = () => new HTTPException(401, { message: "That code is not valid. Request a new one and try again." });
const rateLimited = (verdict: { retryAfterSeconds: number }) => new HTTPException(429, {
  res: new Response(JSON.stringify({ error: { code: "rate_limited", message: "Too many sign-in attempts; wait a while and try again" } }), {
    status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(verdict.retryAfterSeconds) },
  }),
});

/** A channel is offered only once it can actually deliver: WhatsApp once configured; email once Phase 6 wires a provider. */
function usableAuthMethods(env: Bindings, settings: SettingsSnapshot): ("email" | "whatsapp")[] {
  return whatsappConfig(env, settings) !== null ? ["whatsapp"] : [];
}

export function createAuthRoutes() {
  const auth = new Hono<AuthEnv>();
  auth.onError(onError);
  auth.use("*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    await next();
  });
  auth.use("*", refuseCrossSite);

  auth.get("/config", async (context) => {
    const settings = await loadSettings(context.env);
    return context.json({ methods: usableAuthMethods(context.env, settings) });
  });

  auth.post("/request", async (context) => {
    const input = requestInput.parse(await context.req.json());
    const keys = authKeys(context.env);
    const resolved = await resolveIdentifier(keys, input);
    if (!resolved) throw new HTTPException(400, { message: input.method === "email" ? "Enter a valid email address" : "Enter a valid phone number" });
    const settings = await loadSettings(context.env);
    if (!usableAuthMethods(context.env, settings).includes(input.method)) {
      throw new HTTPException(400, { message: "That sign-in method is not available" });
    }
    const repository = authRepository(context.env);

    // Equal work whatever the identifier turns out to be (unknown, no match, or a real customer): the
    // counters move and a code row is written — a decoy that can never be redeemed when there's no
    // customer — and only the delivery differs, after the response. This is what keeps an unregistered
    // email/phone indistinguishable from a registered one.
    const ipVerdict = await repository.hit(`ip:${await keys.mac("ip", context.req.header("CF-Connecting-IP") ?? "unknown")}`, LOGIN_REQUESTS_PER_IP_PER_HOUR);
    if (!ipVerdict.allowed) throw rateLimited(ipVerdict);
    const counter = `${input.method}:${resolved.key}`;
    const wait = await repository.cooldownSeconds(counter);
    if (wait > 0) throw rateLimited({ retryAfterSeconds: wait });
    const verdict = await repository.hit(counter, LOGIN_REQUESTS_PER_IDENTIFIER_PER_HOUR);
    if (!verdict.allowed) throw rateLimited(verdict);

    const customer = await repository.findCustomer(resolved.identifier);
    const code = keys.code();
    const id = `oklc_${crypto.randomUUID()}`;
    await repository.storeCode({
      id, identifierKey: resolved.key, customerId: customer?.id ?? null, method: input.method,
      codeHash: await keys.mac("otp", `${id}:${code}`),
    });
    if (customer) {
      await recordActivity(context.env.DB, {
        actor: { type: "customer", id: customer.id, name: customer.name }, channel: "storefront",
        category: "signin", action: "code_requested", details: { method: input.method },
      });
      // Local development only (localhost and ENVIRONMENT=development and CUSTOMER_OTP_DEV_LOG=true): lets a
      // developer sign in without WhatsApp/email configured. Never active on a deployed Worker.
      if (context.env.CUSTOMER_OTP_DEV_LOG === "true" && isLocalDevelopment(context.env, new URL(context.req.url))) {
        console.log(JSON.stringify({ event: "customer_sign_in_code_dev", method: input.method, code }));
      }
      // The code goes only to the address/number already on file, never to what the caller typed.
      await defer(context, input.method === "email"
        ? deliverEmailCode(context.env, customer.id, customer.email ?? "", code)
        : deliverWhatsAppCode(context.env, settings, customer, code));
    }
    if (Math.random() < 0.05) await defer(context, repository.purge());
    return context.json({ sent: true }, 202);
  });

  auth.post("/verify", async (context) => {
    const input = verifyInput.parse(await context.req.json());
    const keys = authKeys(context.env);
    const repository = authRepository(context.env);
    const resolved = await resolveIdentifier(keys, input);
    if (!resolved || !/^\d{6}$/.test(input.code)) throw invalidCode();

    // An attempt is spent before the comparison, so concurrent guesses can't beat the five-attempt limit.
    const attempt = await repository.takeAttempt(resolved.key, input.method);
    const given = await keys.mac("otp", `${attempt?.id ?? "oklc_none"}:${input.code}`);
    const matches = constantTimeEqual(given, attempt?.codeHash ?? await keys.mac("otp", "oklc_none:decoy"));
    if (attempt?.customerId && !matches) {
      // The code that was typed is never recorded.
      await recordActivity(context.env.DB, {
        actor: { type: "customer", id: attempt.customerId }, channel: "storefront", category: "signin",
        action: "sign_in_failed", details: { method: input.method, reason: "wrong_code" },
      });
    }
    if (!attempt || !attempt.customerId || !matches) throw invalidCode();
    if (!(await repository.redeemCode(attempt.id))) throw invalidCode();
    const customer = await repository.findCustomer(resolved.identifier);
    if (!customer || customer.id !== attempt.customerId) throw invalidCode();

    const session = await repository.createSession(customer.id);
    await recordActivity(context.env.DB, {
      actor: { type: "customer", id: customer.id, name: customer.name }, channel: "storefront", category: "signin",
      action: "signed_in", details: { method: input.method },
    });
    context.header("Set-Cookie", sessionCookie(session.token));
    context.set("customerSession", { id: "", customer, expiresAt: session.expiresAt });
    context.set("customerToken", session.token);
    return context.json(await sessionBody(context));
  });

  auth.post("/invite/redeem", async (context) => {
    const input = redeemInput.parse(await context.req.json());
    const redemption = await authRepository(context.env).redeemInvite(input.code);
    if (!redemption) throw new HTTPException(401, { message: "That invite link is not valid or has already been used." });
    await recordActivity(context.env.DB, {
      actor: { type: "customer", id: redemption.customer.id, name: redemption.customer.name }, channel: "storefront",
      category: "signin", action: "invite_redeemed",
    });
    context.header("Set-Cookie", sessionCookie(redemption.session.token));
    context.set("customerSession", { id: "", customer: redemption.customer, expiresAt: redemption.session.expiresAt });
    context.set("customerToken", redemption.session.token);
    return context.json(await sessionBody(context));
  });

  auth.get("/session", requireCustomer, async (context) => context.json(await sessionBody(context)));

  auth.post("/logout", async (context) => {
    const token = getCookie(context, SESSION_COOKIE);
    if (token) {
      const session = await authRepository(context.env).authenticate(token);
      if (session) {
        const sent = context.req.header(CSRF_HEADER);
        if (sent === undefined || !constantTimeEqual(sent, await authKeys(context.env).mac("csrf", token))) {
          throw new HTTPException(403, { message: "The request was refused; reload and try again" });
        }
      }
      await authRepository(context.env).endSession(token);
      if (session) {
        await recordActivity(context.env.DB, {
          actor: { type: "customer", id: session.customer.id, name: session.customer.name }, channel: "storefront",
          category: "signin", action: "signed_out",
        });
      }
    }
    context.header("Set-Cookie", clearedSessionCookie);
    return context.json({ signedOut: true });
  });

  return auth;
}

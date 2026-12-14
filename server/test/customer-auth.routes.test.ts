// End-to-end HTTP contract for /api/auth/*: the full request-code →
// verify-code → session → logout loop, the invite-redeem alternative entry,
// and the two things a distributor-facing auth endpoint must never do —
// reveal whether an identifier is registered, or accept a cross-site write.
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthRoutes } from "../src/modules/auth/routes";
import { SESSION_COOKIE } from "../src/modules/auth/session";
import type { Bindings } from "../src/types";
import { insertCustomer, insertInviteCode } from "./fixtures";

const SECRET = "test-token-hash-secret-at-least-32-bytes!!";

function testEnv(): Bindings {
  return {
    ...env,
    ENVIRONMENT: "development",
    TOKEN_HASH_SECRET: SECRET,
    CUSTOMER_OTP_DEV_LOG: "true",
    // Present so `/request` offers "whatsapp"; `WHATSAPP_OTP_TEMPLATE` is deliberately left unset so
    // `deliverWhatsAppCode` degrades to a `no_template` log entry instead of calling the real Graph API.
    WHATSAPP_TOKEN: "test-whatsapp-token",
    WHATSAPP_PHONE_NUMBER_ID: "123456789",
  };
}

const auth = createAuthRoutes();

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return auth.fetch(new Request(`https://localhost${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  }), testEnv());
}

function get(path: string, headers: Record<string, string> = {}) {
  return auth.fetch(new Request(`https://localhost${path}`, { headers }), testEnv());
}

function sessionCookieFrom(response: Response): string {
  const setCookie = response.headers.get("Set-Cookie") ?? "";
  const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(setCookie);
  if (!match) throw new Error(`no ${SESSION_COOKIE} cookie in response`);
  return `${SESSION_COOKIE}=${match[1]}`;
}

async function devLoggedCode(run: () => Promise<Response>): Promise<{ response: Response; code: string }> {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const response = await run();
    const line = logSpy.mock.calls.map((call) => String(call[0])).find((text) => text.includes("customer_sign_in_code_dev"));
    if (!line) throw new Error("no dev-logged sign-in code");
    const logged = JSON.parse(line) as { code: string };
    return { response, code: logged.code };
  } finally {
    logSpy.mockRestore();
  }
}

describe("customer auth routes", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  it("GET /config advertises whatsapp once credentials are present", async () => {
    const response = await get("/config");
    expect(await response.json()).toEqual({ methods: ["whatsapp"] });
  });

  it("signs a distributor in end to end and lets them sign out", async () => {
    await insertCustomer(env.DB, { phone: "9876543210", status: "active" });

    const { response: requested, code } = await devLoggedCode(() => post("/request", { method: "whatsapp", phone: "9876543210" }));
    expect(requested.status).toBe(202);
    expect(await requested.json()).toEqual({ sent: true });

    const verified = await post("/verify", { method: "whatsapp", phone: "9876543210", code });
    expect(verified.status).toBe(200);
    const body = await verified.json() as { customer: { phone: string }; csrfToken: string };
    expect(body.customer.phone).toBe("9876543210");
    expect(typeof body.csrfToken).toBe("string");

    const cookie = sessionCookieFrom(verified);
    const session = await get("/session", { Cookie: cookie });
    expect(session.status).toBe(200);

    const loggedOut = await post("/logout", {}, { Cookie: cookie, "X-Orderkeep-CSRF": body.csrfToken });
    expect(await loggedOut.json()).toEqual({ signedOut: true });
    expect((await get("/session", { Cookie: cookie })).status).toBe(401);
  });

  it("rejects logout without the matching CSRF header, even with a valid session cookie", async () => {
    await insertCustomer(env.DB, { phone: "9876543211", status: "active" });
    const { code } = await devLoggedCode(() => post("/request", { method: "whatsapp", phone: "9876543211" }));
    const verified = await post("/verify", { method: "whatsapp", phone: "9876543211", code });
    const cookie = sessionCookieFrom(verified);

    expect((await post("/logout", {}, { Cookie: cookie })).status).toBe(403);
    expect((await get("/session", { Cookie: cookie })).status).toBe(200);
  });

  it("refuses a mutating request whose Origin does not match", async () => {
    const response = await auth.fetch(new Request("https://localhost/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ method: "whatsapp", phone: "9876543210" }),
    }), testEnv());
    expect(response.status).toBe(403);
  });

  it("an unregistered phone number gets the exact same response shape as a registered one", async () => {
    const registered = await post("/request", { method: "whatsapp", phone: "9876543212" });
    const unregistered = await post("/request", { method: "whatsapp", phone: "0000000000" });
    expect(unregistered.status).toBe(registered.status);
    expect(await unregistered.json()).toEqual(await registered.json());
  });

  it("rejects a wrong code without revealing whether the identifier is registered", async () => {
    await insertCustomer(env.DB, { phone: "9876543213", status: "active" });
    await post("/request", { method: "whatsapp", phone: "9876543213" });
    const unknown = await post("/verify", { method: "whatsapp", phone: "0000000001", code: "000000" });
    const known = await post("/verify", { method: "whatsapp", phone: "9876543213", code: "000000" });
    expect(unknown.status).toBe(401);
    expect(known.status).toBe(401);
  });

  it("an invited (not yet active) customer cannot request a code", async () => {
    await insertCustomer(env.DB, { phone: "9876543214", status: "invited" });
    const response = await post("/request", { method: "whatsapp", phone: "9876543214" });
    // Same decoy shape as an unregistered number — invited customers are indistinguishable from unknown ones.
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ sent: true });
  });

  it("redeems an invite, activating the customer and starting a session", async () => {
    const customerId = await insertCustomer(env.DB, { status: "invited" });
    const { code } = await insertInviteCode(env.DB, SECRET, { customerId });

    const response = await post("/invite/redeem", { code });
    expect(response.status).toBe(200);
    const body = await response.json() as { customer: { id: string } };
    expect(body.customer.id).toBe(customerId);
    expect(response.headers.get("Set-Cookie")).toContain(SESSION_COOKIE);

    const status = await env.DB.prepare("SELECT status FROM customers WHERE id = ?").bind(customerId).first<{ status: string }>();
    expect(status?.status).toBe("active");
  });

  it("rejects redeeming the same invite twice", async () => {
    const customerId = await insertCustomer(env.DB, { status: "invited" });
    const { code } = await insertInviteCode(env.DB, SECRET, { customerId });

    expect((await post("/invite/redeem", { code })).status).toBe(200);
    expect((await post("/invite/redeem", { code })).status).toBe(401);
  });

  it("GET /session without a cookie is unauthorized", async () => {
    expect((await get("/session")).status).toBe(401);
  });
});

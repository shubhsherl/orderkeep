import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createLocalAdminLoginRoutes, requireAdminAccess, type AdminEnv } from "../src/modules/admin/access";

const LOCAL_SECRET = "a-local-admin-secret-of-forty-characters";

function buildApp() {
  // Mirrors index.ts: `requireAdminAccess` only guards the protected routes,
  // mounted separately from the (unprotected, local-only) login page — not a
  // single app-wide `app.use("*", ...)`, which would 401 the login page too.
  const protectedRoutes = new Hono<AdminEnv>();
  protectedRoutes.use("*", requireAdminAccess);
  protectedRoutes.get("/ping", (c) => c.json({ adminId: c.get("adminId") }));
  protectedRoutes.post("/ping", (c) => c.json({ adminId: c.get("adminId") }));

  const app = new Hono<AdminEnv>();
  app.route("/admin/api", protectedRoutes);
  app.route("/", createLocalAdminLoginRoutes());
  return app;
}

describe("requireAdminAccess — local development", () => {
  const app = buildApp();
  const devEnv = { ...env, ENVIRONMENT: "development", LOCAL_ADMIN_SECRET: LOCAL_SECRET };

  it("rejects a request with no credentials", async () => {
    const res = await app.fetch(new Request("https://localhost/admin/api/ping"), devEnv);
    expect(res.status).toBe(401);
  });

  it("rejects a wrong bearer token", async () => {
    const res = await app.fetch(
      new Request("https://localhost/admin/api/ping", { headers: { Authorization: "Bearer wrong" } }),
      devEnv,
    );
    expect(res.status).toBe(401);
  });

  it("accepts the configured bearer token", async () => {
    const res = await app.fetch(
      new Request("https://localhost/admin/api/ping", { headers: { Authorization: `Bearer ${LOCAL_SECRET}` } }),
      devEnv,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ adminId: "local" });
  });

  it("blocks a mutating request whose Origin does not match, even with a valid bearer token", async () => {
    const res = await app.fetch(
      new Request("https://localhost/admin/api/ping", {
        method: "POST",
        headers: { Authorization: `Bearer ${LOCAL_SECRET}`, Origin: "https://evil.example" },
      }),
      devEnv,
    );
    expect(res.status).toBe(401);
  });

  it("allows a mutating request whose Origin matches", async () => {
    const res = await app.fetch(
      new Request("https://localhost/admin/api/ping", {
        method: "POST",
        headers: { Authorization: `Bearer ${LOCAL_SECRET}`, Origin: "https://localhost" },
      }),
      devEnv,
    );
    expect(res.status).toBe(200);
  });

  it("500s when LOCAL_ADMIN_SECRET is not configured", async () => {
    const res = await app.fetch(new Request("https://localhost/admin/api/ping"), { ...env, ENVIRONMENT: "development" });
    expect(res.status).toBe(500);
  });

  describe("local sign-in page", () => {
    it("serves the sign-in form only in local development", async () => {
      const res = await app.fetch(new Request("https://localhost/admin/login"), devEnv);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Local administrator sign in");
    });

    it("404s outside local development", async () => {
      const res = await app.fetch(new Request("https://example.com/admin/login"), { ...env, ENVIRONMENT: "test" });
      expect(res.status).toBe(404);
    });

    it("signs in with the correct secret and the resulting cookie then authenticates /ping", async () => {
      const loginRes = await app.fetch(
        new Request("https://localhost/admin/session", {
          method: "POST",
          headers: { Origin: "https://localhost", "Content-Type": "application/x-www-form-urlencoded" },
          body: `secret=${encodeURIComponent(LOCAL_SECRET)}`,
        }),
        devEnv,
      );
      expect(loginRes.status).toBe(303);
      expect(loginRes.headers.get("Location")).toBe("/admin");
      const setCookie = loginRes.headers.get("Set-Cookie");
      expect(setCookie).toBeTruthy();
      const cookie = setCookie!.split(";")[0];

      const pingRes = await app.fetch(new Request("https://localhost/admin/api/ping", { headers: { Cookie: cookie } }), devEnv);
      expect(pingRes.status).toBe(200);
      expect(await pingRes.json()).toEqual({ adminId: "local" });
    });

    it("rejects the wrong secret", async () => {
      const res = await app.fetch(
        new Request("https://localhost/admin/session", {
          method: "POST",
          headers: { Origin: "https://localhost", "Content-Type": "application/x-www-form-urlencoded" },
          body: "secret=wrong",
        }),
        devEnv,
      );
      expect(res.status).toBe(401);
    });

    it("rejects a mismatched Origin", async () => {
      const res = await app.fetch(
        new Request("https://localhost/admin/session", {
          method: "POST",
          headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
          body: `secret=${encodeURIComponent(LOCAL_SECRET)}`,
        }),
        devEnv,
      );
      expect(res.status).toBe(401);
    });
  });
});

describe("requireAdminAccess — production (Cloudflare Access)", () => {
  const app = buildApp();
  const prodEnv = {
    ...env,
    ENVIRONMENT: "production",
    ACCESS_TEAM_DOMAIN: "https://my-team.cloudflareaccess.com",
    ACCESS_AUDIENCE: "test-audience",
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects a request with no Access JWT", async () => {
    const res = await app.fetch(new Request("https://admin.example.com/admin/api/ping"), prodEnv);
    expect(res.status).toBe(401);
  });

  it("500s when Access is not configured", async () => {
    const res = await app.fetch(
      new Request("https://admin.example.com/admin/api/ping", { headers: { "Cf-Access-Jwt-Assertion": "token" } }),
      { ...env, ENVIRONMENT: "production" },
    );
    expect(res.status).toBe(500);
  });

  it("500s when ACCESS_TEAM_DOMAIN is not a cloudflareaccess.com URL", async () => {
    const res = await app.fetch(
      new Request("https://admin.example.com/admin/api/ping", { headers: { "Cf-Access-Jwt-Assertion": "token" } }),
      { ...env, ENVIRONMENT: "production", ACCESS_TEAM_DOMAIN: "https://evil.example", ACCESS_AUDIENCE: "aud" },
    );
    expect(res.status).toBe(500);
  });

  it("rejects an Access JWT that fails verification", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ keys: [] }))));
    const res = await app.fetch(
      new Request("https://admin.example.com/admin/api/ping", { headers: { "Cf-Access-Jwt-Assertion": "not-a-jwt" } }),
      prodEnv,
    );
    expect(res.status).toBe(401);
  });

  it("accepts a valid Access JWT and exposes the verified, lower-cased email as adminId", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
    const privateJwk = (await crypto.subtle.exportKey("jwk", keyPair.privateKey)) as JsonWebKey;
    const kid = "test-key-1";

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        expect(url).toBe(`${prodEnv.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, alg: "RS256" }] }));
      }),
    );

    const now = Math.floor(Date.now() / 1000);
    const token = await sign(
      {
        email: "Distributor-Admin@Example.com",
        iss: prodEnv.ACCESS_TEAM_DOMAIN,
        aud: prodEnv.ACCESS_AUDIENCE,
        iat: now,
        exp: now + 3600,
      },
      { ...privateJwk, alg: "RS256", kid },
    );

    const res = await app.fetch(
      new Request("https://admin.example.com/admin/api/ping", { headers: { "Cf-Access-Jwt-Assertion": token } }),
      prodEnv,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ adminId: "distributor-admin@example.com" });
  });
});

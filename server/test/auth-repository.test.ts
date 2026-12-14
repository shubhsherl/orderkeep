// Deterministic, clock-driven tests of the compliance-critical rate-limit
// and one-time-code invariants `modules/auth/repository.ts` is relied on to
// enforce — the same reason `schema-integrity.test.ts` exists for money.
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { authCrypto } from "../src/security/crypto";
import {
  createAuthRepository, LOGIN_CODE_MAX_ATTEMPTS, LOGIN_CODE_TTL_SECONDS, LOGIN_RESEND_COOLDOWN_SECONDS,
  SESSION_TTL_SECONDS,
} from "../src/modules/auth/repository";
import { insertCustomer, insertInviteCode } from "./fixtures";

const SECRET = "test-token-hash-secret-at-least-32-bytes!!";

function clockAt(seconds: number) {
  return () => seconds;
}

describe("auth repository", { concurrent: false }, () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    await reset();
  });

  describe("rate limiting", () => {
    it("allows up to the limit within an hour, then refuses", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      for (let i = 0; i < 5; i++) {
        expect(await repo.hit("k", 5)).toEqual({ allowed: true });
      }
      const verdict = await repo.hit("k", 5);
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) expect(verdict.retryAfterSeconds).toBeGreaterThan(0);
    });

    it("resets the window once an hour has passed", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      for (let i = 0; i < 5; i++) await repo.hit("k", 5);
      expect((await repo.hit("k", 5)).allowed).toBe(false);

      const later = createAuthRepository(env.DB, SECRET, clockAt(1000 + 3601));
      expect(await later.hit("k", 5)).toEqual({ allowed: true });
    });

    it("reports a resend cooldown that counts down to zero", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      await repo.hit("resend", 100);
      expect(await repo.cooldownSeconds("resend")).toBe(LOGIN_RESEND_COOLDOWN_SECONDS);

      const later = createAuthRepository(env.DB, SECRET, clockAt(1000 + LOGIN_RESEND_COOLDOWN_SECONDS));
      expect(await later.cooldownSeconds("resend")).toBe(0);
    });
  });

  describe("one-time codes", () => {
    it("rejects a code once more than the attempt limit has been spent", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB);
      await repo.storeCode({ id: "c1", identifierKey: "ik", customerId, method: "email", codeHash: "hash" });
      for (let i = 0; i < LOGIN_CODE_MAX_ATTEMPTS; i++) {
        expect(await repo.takeAttempt("ik", "email")).not.toBeNull();
      }
      expect(await repo.takeAttempt("ik", "email")).toBeNull();
    });

    it("never matches a decoy code (customerId null) even against its own stored hash", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      await repo.storeCode({ id: "c1", identifierKey: "ik", customerId: null, method: "email", codeHash: "decoy-hash" });
      const attempt = await repo.takeAttempt("ik", "email");
      expect(attempt).toEqual({ id: "c1", customerId: null, codeHash: "decoy-hash" });
      // The route layer treats `customerId === null` as always-invalid regardless of hash match; the
      // repository itself just returns what's stored, which is the contract this test pins.
    });

    it("ignores an expired code", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB);
      await repo.storeCode({ id: "c1", identifierKey: "ik", customerId, method: "email", codeHash: "hash" });

      const later = createAuthRepository(env.DB, SECRET, clockAt(1000 + LOGIN_CODE_TTL_SECONDS + 1));
      expect(await later.takeAttempt("ik", "email")).toBeNull();
    });

    it("issuing a new code invalidates the previous unredeemed one for the same identifier", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB);
      await repo.storeCode({ id: "c1", identifierKey: "ik", customerId, method: "email", codeHash: "hash1" });
      await repo.storeCode({ id: "c2", identifierKey: "ik", customerId, method: "email", codeHash: "hash2" });

      const attempt = await repo.takeAttempt("ik", "email");
      expect(attempt?.id).toBe("c2");
    });

    it("redeemCode is single-use", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB);
      await repo.storeCode({ id: "c1", identifierKey: "ik", customerId, method: "email", codeHash: "hash" });
      expect(await repo.redeemCode("c1")).toBe(true);
      expect(await repo.redeemCode("c1")).toBe(false);
    });
  });

  describe("sessions", () => {
    it("authenticates a freshly created session and rejects a wrong token", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB, { name: "Distributor One" });
      const session = await repo.createSession(customerId);

      const authenticated = await repo.authenticate(session.token);
      expect(authenticated?.customer.id).toBe(customerId);
      expect(authenticated?.customer.name).toBe("Distributor One");
      expect(await repo.authenticate(`${session.token}x`)).toBeNull();
    });

    it("rejects an expired session", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB);
      const session = await repo.createSession(customerId);

      const later = createAuthRepository(env.DB, SECRET, clockAt(1000 + SESSION_TTL_SECONDS + 1));
      expect(await later.authenticate(session.token)).toBeNull();
    });

    it("rejects a session for a customer who is no longer active", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB, { status: "active" });
      const session = await repo.createSession(customerId);
      await env.DB.prepare("UPDATE customers SET status = 'suspended' WHERE id = ?").bind(customerId).run();

      expect(await repo.authenticate(session.token)).toBeNull();
    });

    it("endSession makes the token unusable", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB);
      const session = await repo.createSession(customerId);
      await repo.endSession(session.token);
      expect(await repo.authenticate(session.token)).toBeNull();
    });
  });

  describe("findCustomer", () => {
    it("matches an active customer by email, never an invited one", async () => {
      // `email` here is whatever the caller already normalized (lower-cased) — the repository
      // itself does not fold case; `normalizeEmail` does that upstream, in `routes.ts`.
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      await insertCustomer(env.DB, { email: "distributor@example.com", status: "invited" });
      const activeId = await insertCustomer(env.DB, { email: "active@example.com", status: "active" });

      expect(await repo.findCustomer({ method: "email", email: "distributor@example.com" })).toBeNull();
      const found = await repo.findCustomer({ method: "email", email: "active@example.com" });
      expect(found?.id).toBe(activeId);
    });

    it("matches a phone by its last 10 digits regardless of formatting", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB, { phone: "+91 98765-43210", status: "active" });

      const found = await repo.findCustomer({ method: "whatsapp", phoneKey: "9876543210" });
      expect(found?.id).toBe(customerId);
    });
  });

  describe("redeemInvite", () => {
    it("activates an invited customer and starts a session", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const { code } = await insertInviteCode(env.DB, SECRET, { customerId });

      const redemption = await repo.redeemInvite(code);
      expect(redemption?.customer.id).toBe(customerId);

      const customer = await env.DB.prepare("SELECT status, invite_only_accepted_at FROM customers WHERE id = ?")
        .bind(customerId).first<{ status: string; invite_only_accepted_at: number | null }>();
      expect(customer?.status).toBe("active");
      expect(customer?.invite_only_accepted_at).not.toBeNull();
    });

    it("is single-use", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const { code } = await insertInviteCode(env.DB, SECRET, { customerId });

      expect(await repo.redeemInvite(code)).not.toBeNull();
      expect(await repo.redeemInvite(code)).toBeNull();
    });

    it("rejects an expired invite", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const { code } = await insertInviteCode(env.DB, SECRET, { customerId, expiresAt: 900 });

      expect(await repo.redeemInvite(code)).toBeNull();
    });

    it("rejects a revoked invite", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      const customerId = await insertCustomer(env.DB, { status: "invited" });
      const { code } = await insertInviteCode(env.DB, SECRET, { customerId, revokedAt: 999 });

      expect(await repo.redeemInvite(code)).toBeNull();
    });

    it("rejects a code that was never issued", async () => {
      const repo = createAuthRepository(env.DB, SECRET, clockAt(1000));
      expect(await repo.redeemInvite("not-a-real-code")).toBeNull();
    });
  });

  it("the invite code hash derivation is deterministic per secret (sanity on authCrypto wiring)", async () => {
    const a = await authCrypto(SECRET).mac("invite", "abc");
    const b = await authCrypto(SECRET).mac("invite", "abc");
    expect(a).toBe(b);
  });
});

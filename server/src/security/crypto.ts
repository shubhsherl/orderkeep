// Keyed hashing and randomness for customer sign-in, ported from linekeep's
// `security/web-crypto.ts`. Every purpose derives its own HMAC key (HKDF)
// from TOKEN_HASH_SECRET, so a value hashed for one purpose (e.g. a session
// token) can never be replayed as another (e.g. an OTP).
const encoder = new TextEncoder();

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export type CryptoPurpose = "session" | "csrf" | "otp" | "email" | "phone" | "ip" | "invite";

export interface AuthCrypto {
  /** HMAC-SHA256 of `value` under the purpose's key, as lower-case hex. */
  mac(purpose: CryptoPurpose, value: string): Promise<string>;
  /** 256 random bits as hex. */
  token(): string;
  /** Six uniformly random digits. */
  code(): string;
}

const instances = new Map<string, AuthCrypto>();

/** Built once per secret per isolate; `TOKEN_HASH_SECRET` is a deployment constant. */
export function authCrypto(secret: string | undefined): AuthCrypto {
  if (typeof secret !== "string" || encoder.encode(secret).byteLength < 32) {
    throw new Error("TOKEN_HASH_SECRET must contain at least 32 bytes");
  }
  let instance = instances.get(secret);
  if (!instance) {
    instance = build(secret);
    instances.set(secret, instance);
  }
  return instance;
}

function build(secret: string): AuthCrypto {
  const root = crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveBits"]);
  const keys = new Map<CryptoPurpose, Promise<CryptoKey>>();
  const key = (purpose: CryptoPurpose): Promise<CryptoKey> => {
    let derived = keys.get(purpose);
    if (!derived) {
      derived = root.then(async (material) => crypto.subtle.importKey(
        "raw",
        await crypto.subtle.deriveBits(
          { name: "HKDF", hash: "SHA-256", salt: encoder.encode("orderkeep:auth:v1"), info: encoder.encode(purpose) },
          material,
          256,
        ),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ));
      keys.set(purpose, derived);
    }
    return derived;
  };
  return {
    async mac(purpose, value) {
      return hex(new Uint8Array(await crypto.subtle.sign("HMAC", await key(purpose), encoder.encode(value))));
    },
    token: () => hex(crypto.getRandomValues(new Uint8Array(32))),
    /**
     * Six digits, uniform: draws past the largest multiple of a million are redrawn instead of folded back,
     * which would favour small codes.
     */
    code(): string {
      const limit = Math.floor(2 ** 32 / 1_000_000) * 1_000_000;
      const draw = new Uint32Array(1);
      do crypto.getRandomValues(draw); while (draw[0] >= limit);
      return String(draw[0] % 1_000_000).padStart(6, "0");
    },
  };
}

/** Compares two strings without stopping at the first difference. */
export function constantTimeEqual(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

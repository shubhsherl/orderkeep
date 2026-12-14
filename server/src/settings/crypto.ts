// AES-256-GCM encryption for secret settings (WhatsApp tokens, payment
// keys), ported from linekeep's `settings/crypto.ts`. Keyed off the same
// TOKEN_HASH_SECRET as `security/crypto.ts`'s HMACs — a distinct HKDF salt
// and info string keep the derived keys from ever overlapping.
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const version = "v1";
const hkdfSalt = encoder.encode("orderkeep-settings-salt");
const hkdfInfo = encoder.encode("orderkeep:settings:aes-256-gcm:v1");

export class SettingsCryptoError extends Error {}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new SettingsCryptoError("Malformed ciphertext");
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** True when TOKEN_HASH_SECRET can seed the encryption key (same minimum as the auth HMACs). */
export function canEncrypt(secret: string | undefined): secret is string {
  return typeof secret === "string" && encoder.encode(secret).byteLength >= 32;
}

/**
 * A per-deployment AES-256-GCM cipher keyed from TOKEN_HASH_SECRET via HKDF-SHA256. Each value gets a
 * fresh random 96-bit IV, and the setting's key name is the additional authenticated data, so a
 * ciphertext copied to a different key (or tampered with) fails to decrypt. Format:
 * `v1.<iv>.<ciphertext+tag>`, base64url.
 */
export interface SettingsCipher {
  /** Encrypts `plaintext` for storage under `settingKey`. */
  encrypt(settingKey: string, plaintext: string): Promise<string>;
  /** Decrypts a value previously returned by `encrypt` for the same `settingKey`. */
  decrypt(settingKey: string, stored: string): Promise<string>;
}

export async function createSettingsCipher(secret: string): Promise<SettingsCipher> {
  if (!canEncrypt(secret)) throw new SettingsCryptoError("TOKEN_HASH_SECRET must contain at least 32 bytes");
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: hkdfSalt, info: hkdfInfo },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  return {
    async encrypt(settingKey: string, plaintext: string): Promise<string> {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(settingKey) }, key, encoder.encode(plaintext),
      );
      return `${version}.${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
    },
    async decrypt(settingKey: string, stored: string): Promise<string> {
      const parts = stored.split(".");
      if (parts.length !== 3 || parts[0] !== version) throw new SettingsCryptoError("Unsupported ciphertext");
      try {
        const opened = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: fromBase64url(parts[1]), additionalData: encoder.encode(settingKey) },
          key, fromBase64url(parts[2]),
        );
        return decoder.decode(opened);
      } catch {
        // The platform error says nothing useful and must never carry material into logs.
        throw new SettingsCryptoError("Setting cannot be decrypted");
      }
    },
  };
}


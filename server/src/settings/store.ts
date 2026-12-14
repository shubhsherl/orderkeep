import { canEncrypt, createSettingsCipher, SettingsCryptoError, type SettingsCipher } from "./crypto";

export interface SettingChange {
  key: string;
  /** null deletes the row. */
  value: string | null;
  /** Encrypt the value at rest. */
  secret?: boolean;
}

export interface LoadedSetting {
  value: string;
  isSecret: boolean;
}

/** Thrown when a secret must be stored or read but TOKEN_HASH_SECRET cannot seed the encryption key. */
export class SettingsEncryptionUnavailableError extends Error {
  constructor() {
    super("Reading or saving secret settings needs TOKEN_HASH_SECRET (at least 32 bytes) to be set on the server");
  }
}

export interface SettingsStore {
  /** Every stored value, decrypted. Throws `SettingsEncryptionUnavailableError` if a secret row exists but cannot be decrypted. */
  loadAll(): Promise<Map<string, LoadedSetting>>;
  /** Applies every change in one batch. */
  save(changes: SettingChange[]): Promise<void>;
}

// One derived cipher per isolate; the secret is a deployment constant.
let cachedCipher: { secret: string; cipher: Promise<SettingsCipher> } | undefined;

function cipherFor(secret: string): Promise<SettingsCipher> {
  if (cachedCipher?.secret !== secret) {
    const cipher = createSettingsCipher(secret);
    cipher.catch(() => {
      if (cachedCipher?.cipher === cipher) cachedCipher = undefined;
    });
    cachedCipher = { secret, cipher };
  }
  return cachedCipher.cipher;
}

interface SettingRow {
  key: string;
  value: string;
  is_secret: number;
}

export function createSettingsStore(db: D1Database, tokenHashSecret: string | undefined): SettingsStore {
  return {
    async loadAll() {
      const { results } = await db.prepare("SELECT key, value, is_secret FROM app_settings").all<SettingRow>();
      const hasSecret = results.some((row) => row.is_secret === 1);
      const cipher = hasSecret && canEncrypt(tokenHashSecret) ? await cipherFor(tokenHashSecret) : null;
      if (hasSecret && !cipher) throw new SettingsEncryptionUnavailableError();
      const loaded = new Map<string, LoadedSetting>();
      for (const row of results) {
        try {
          const value = row.is_secret === 1 ? await cipher!.decrypt(row.key, row.value) : row.value;
          loaded.set(row.key, { value, isSecret: row.is_secret === 1 });
        } catch (error) {
          if (error instanceof SettingsCryptoError) throw new SettingsEncryptionUnavailableError();
          throw error;
        }
      }
      return loaded;
    },

    async save(changes) {
      const needsCipher = changes.some((change) => change.secret && change.value !== null);
      if (needsCipher && !canEncrypt(tokenHashSecret)) throw new SettingsEncryptionUnavailableError();
      const cipher = needsCipher ? await cipherFor(tokenHashSecret!) : null;
      const now = Math.floor(Date.now() / 1000);
      const statements: D1PreparedStatement[] = [];
      for (const change of changes) {
        if (change.value === null) {
          statements.push(db.prepare("DELETE FROM app_settings WHERE key = ?").bind(change.key));
          continue;
        }
        const stored = change.secret ? await cipher!.encrypt(change.key, change.value) : change.value;
        statements.push(db.prepare(
          `INSERT INTO app_settings (key, value, is_secret, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_secret = excluded.is_secret, updated_at = excluded.updated_at`,
        ).bind(change.key, stored, change.secret ? 1 : 0, now));
      }
      if (statements.length > 0) await db.batch(statements);
    },
  };
}

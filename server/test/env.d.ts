// Global ambient augmentation of the `Env` type used by `cloudflare:workers`
// and `cloudflare:test` inside the test runtime. Deliberately not imported
// from `../src/types` — this file must stay a global script (no top-level
// import/export) for `declare namespace Cloudflare` to merge into the
// ambient global namespace the Workers Vitest plugin reads `env`'s type
// from. Keep in sync with `../src/types.ts`'s `Bindings`.
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    DOCS: R2Bucket;
    ENVIRONMENT: string;
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUDIENCE?: string;
    LOCAL_ADMIN_SECRET?: string;
    TOKEN_HASH_SECRET?: string;
    CUSTOMER_OTP_DEV_LOG?: string;
    DEFAULT_INVITE_ONLY?: string;
    WHATSAPP_TOKEN?: string;
    WHATSAPP_PHONE_NUMBER_ID?: string;
    WHATSAPP_WABA_ID?: string;
    WHATSAPP_GRAPH_VERSION?: string;
    // Defined in `vitest.config.ts`, consumed by `apply-migrations.ts`.
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }

  // Types `exports.default` (used by `exports.default.fetch(...)` in tests)
  // from the `main` Worker's actual exports instead of `{}`.
  interface GlobalProps {
    mainModule: typeof import("../src/index");
  }
}

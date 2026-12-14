import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Self-contained test config: no `wrangler.jsonc` dependency (that file is
// gitignored and holds real per-deployment resource IDs — see
// wrangler.example.jsonc). Tests get their own synthetic local D1/R2
// bindings instead, so `npm test` behaves identically on every machine and
// in CI with zero setup.
export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        main: "./src/index.ts",
        miniflare: {
          compatibilityDate: "2024-09-23",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: ["DB"],
          r2Buckets: ["DOCS"],
          bindings: {
            ENVIRONMENT: "test",
            // Test-only binding so the setup file below can apply migrations
            // to the local D1 instance before any test runs.
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});

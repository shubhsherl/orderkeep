import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Setup files run outside per-test-file storage isolation and may run more
// than once. `applyD1Migrations()` only applies migrations that have not
// already been applied, so calling it unconditionally here is safe — this
// is also reused as the `beforeEach` in test files that call `reset()` for
// full per-test isolation (see test/schema-integrity.test.ts).
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

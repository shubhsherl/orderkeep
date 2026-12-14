export interface Bindings {
  DB: D1Database;
  DOCS: R2Bucket;
  ENVIRONMENT: string;

  /** Cloudflare Access team domain, e.g. "https://my-team.cloudflareaccess.com". Required in production. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access application audience (AUD) tag for admin.*. Required in production. */
  ACCESS_AUDIENCE?: string;
  /** Local development only: lets `/admin/api/*` be reached without Cloudflare Access, via a Bearer token or signed-cookie session matching this secret (>= 32 bytes). Ignored when ENVIRONMENT is "production". */
  LOCAL_ADMIN_SECRET?: string;
}

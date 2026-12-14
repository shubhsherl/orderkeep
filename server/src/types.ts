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

  /**
   * Keys every customer-auth HMAC/session token and (with a distinct HKDF label) the settings encryption
   * cipher (>= 32 bytes). Required for any customer to sign in or for secret settings to be saved.
   */
  TOKEN_HASH_SECRET?: string;
  /** Local development only: logs a requested sign-in code to the console instead of delivering it, so a developer can sign in without WhatsApp configured. Ignored unless ENVIRONMENT is "development" and the request is to localhost. */
  CUSTOMER_OTP_DEV_LOG?: string;
  /** Default for the `features.inviteOnly` setting until an administrator has stored one explicitly. */
  DEFAULT_INVITE_ONLY?: string;

  /** WhatsApp Cloud API credentials, used only until an administrator stores the same fields under Settings. */
  WHATSAPP_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_WABA_ID?: string;
  WHATSAPP_GRAPH_VERSION?: string;

  /** Razorpay credentials, used only until an administrator stores the same fields under Settings. */
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  RAZORPAY_CURRENCY?: string;
}

# Orderkeep — Plan

A self-hosted, invite-only B2B storefront: customers (distributors/wholesale
accounts) order at their own negotiated rates from a PWA; admins manage
customers, catalog, pricing, orders, documents and tracking from one admin
panel. Built so anyone can clone it and stand up their own store, the same
way [linekeep](https://github.com/shubhsherl/linekeep) lets anyone stand up
their own call-tracking workspace.

First deployment target: `store.eldermarketings.com` (storefront) /
`admin.eldermarketings.com` (admin), a pharma distributor business. Nothing
Eldermarketings-specific belongs in code — only in that deployment's Config.

## Decisions and why

| Decision | Reasoning |
|---|---|
| **Not Medusa / not a Node commerce framework** | Needed something that runs on Cloudflare's free tier. Medusa is a long-lived Node process with a Redis-backed job queue and native deps — architecturally incompatible with Workers' per-request V8 isolate model, not just "harder to deploy." |
| **Cloudflare Workers + Hono + D1 + private R2 + Cloudflare Access** | Exact architecture linekeep already runs in production for a comparably complex app (WhatsApp inbox, OTP auth, invite codes, encrypted config, FCM push). $0 infra, proven patterns, one codebase shape to operate. |
| **New repo, not merged into linekeep's deployment** | Shared D1/Worker would mix two unrelated businesses' data (orders/payments/GST docs next to call recordings) in one blast radius, and couple their release/crash domains. Isolation costs nothing extra — Workers/D1/R2/Access are all per-project to create. |
| **Fork the *code*, not the *app*** | Several linekeep modules are directly reusable with renaming: OTP/session auth, encrypted settings, WhatsApp Cloud API client, append-only activity log, invite/enrollment-code pattern, Access JWT verification, guided `npm run setup` provisioning script. |
| **Open source, MIT** | Same reasoning as linekeep: self-hosters bring their own Cloudflare account, own Meta/WhatsApp app, own payment keys. Nothing proprietary lives in the repo. |
| **Payment: pluggable provider interface** | Razorpay is the default/example implementation; other self-hosters can implement the same interface for Stripe/PayPal. Online payment is customer-facing at checkout; **credit/on-account orders can only be created from the admin side** (draft order flow), never exposed as a checkout option. |
| **Pricing: tiers + per-customer negotiation** | Customers belong to a price tier (A/B/C) with its own price list. A customer can request a negotiated rate; admin reviews and creates the order directly at the agreed price (no separate draft-order concept needed — admin just has full line-price control when building an order on a customer's behalf). |
| **Order documents as attachments, not a billing system** | Real invoicing/billing is external today. Orders carry an `order_documents` table (invoice / e-way bill / transport receipt / other, admin-uploaded to R2) rather than attempting to reproduce billing logic. |
| **Invite-only is a toggle, not hardcoded** | Mirrors linekeep's feature-switch pattern (Customers/WhatsApp on/off). Default `inviteOnly: true`; a self-hoster who wants open signup can flip it off. |
| **Every phase ships with tests, not deferred to "hardening"** | Orderkeep is customer-facing and moves money/documents; linekeep (internal tool) shipped with zero tests and that's acceptable there, not here. Uses `@cloudflare/vitest-plugin` against real `workerd` + local D1 (migrations applied in a setup file), not mocks — the same gap analysis that flagged idempotency/settlement-claim/refund-tracking before any checkout code existed (see `migrations/0002_order_integrity.sql`) gets a `test/schema-integrity.test.ts` pinning those rules so a later migration can't silently drop one. CI (`.github/workflows/verify.yml`) runs `typecheck` + `typecheck:test` + `test` on every push/PR. |

## Testing

- `npm run typecheck` — production `src/` only, the fast static check for any
  non-behavioral change (rename, signature, import).
- `npm test` — `@cloudflare/vitest-plugin` running real `workerd` + local D1
  (migrations auto-applied), not mocks. One test file per router/concern;
  `test/schema-integrity.test.ts` specifically pins the constraints a later
  migration must not regress (unique idempotency key, CHECK'd status/payment
  enums, refund tracking defaults).
- `npm run typecheck:test` — type-checks `test/` against the Workers runtime
  ambient types (`cloudflare:test`, `cloudflare:workers`).
- Every phase below ends when its own routes have integration tests
  exercising the money/compliance-relevant paths it adds (checkout
  idempotency, webhook settlement-claim, refund amounts, invite-code
  single-use) — not a separate "write tests" phase at the end.

## Architecture

```mermaid
flowchart LR
  subgraph Customer
    PWA["Storefront PWA\nWorkers Static Assets\nmanifest + service worker"]
  end
  subgraph Staff
    ADMIN["/admin\nCloudflare Access-protected"]
  end
  PWA -->|fetch /api/*| W[Cloudflare Worker\nHono]
  ADMIN -->|fetch /admin/api/*| W
  W --> D1[(D1\nproducts, price tiers, customers,\norders, invites, settings)]
  W --> R2[(Private R2\nproduct images, invoices,\ne-way bills, transport receipts)]
  W -->|fetch| PAY[Payment provider\nRazorpay default]
  W -->|fetch| WA[WhatsApp Cloud API]
  W --> CRON[Cron Trigger\norder reminders, invite expiry]
```

One Worker hosts the API, the admin UI, and serves the storefront's static
PWA shell — same "one Worker" shape as linekeep.

## Modules ported from linekeep (renamed, not copied verbatim)

| linekeep module | Becomes in orderkeep |
|---|---|
| Employee-web OTP auth (`web_login_codes`, `web_sessions`, CSRF, cookie) | Customer login (email or WhatsApp OTP, no password) |
| Enrollment/recovery invitation codes | Customer invite codes (admin creates account → one-use invite link) |
| Settings module (AES-256-GCM secrets in D1, deployment-var fallback) | Same, holds payment + WhatsApp credentials per deployment |
| `modules/whatsapp/send.ts` | Same, unchanged — order-status templates instead of chat/OTP templates |
| Access JWT verification middleware | Same, protects `/admin*` |
| Append-only `activity_log` | Same pattern, new action catalog for orders/customers/documents |
| `scripts/setup.ts` guided provisioner | Same shape, provisions orderkeep's own Worker/D1/R2/Access app |

Not ported: call/recording sync, Samsung recording matching, Android app,
manager/team hierarchy, APK download page — none of it applies here.

## Core schema (new)

- `customers` — invited accounts (name, phone, email, GST, price_tier_id, status)
- `price_tiers`, `price_tier_products` — per-tier rate overrides on the catalog
- `products` — catalog (name, combination, packing, MRP, base rate)
- `orders`, `order_items`, `order_status_history` — placed → confirmed → packed → shipped → delivered
- `price_negotiation_requests` — customer-submitted ask → admin-resolved into an order at an agreed price
- `order_documents` — type (invoice / eway_bill / transport_receipt / other) + R2 key, admin-uploaded
- `payments` — provider, provider_ref, status; `credit` orders are admin-only and never offered at storefront checkout
- `app_settings`, `activity_log` — ported as-is in shape

## Open-source generalization checklist

- No store branding/name/colors/currency in code — Config tab only.
- No India-specific hardcoding: `order_documents.type` is free text with
  presets in the UI, not a fixed enum; GST/e-way bill is one deployment's
  convention, not a schema assumption.
- `wrangler.jsonc` / `.dev.vars` gitignored; `wrangler.example.jsonc` +
  `.dev.vars.example` committed, same as linekeep.
- Payment and WhatsApp are both off until configured; checkout and
  notification code paths degrade (not crash) when unconfigured.
- MIT license, `CONTRIBUTING.md`, `SECURITY.md`, `docs/SETUP.md` — same
  documentation shape as linekeep so the pattern is familiar to anyone who's
  already set one of these up.

## Future (not now): linking linekeep and orderkeep

Not mandatory for v1. Noted so the data model doesn't accidentally block it:

- **Shared admin login, no new code**: register both admin hostnames as
  separate Cloudflare Access *Applications* under the **same Access team /
  identity provider**. SSO happens at the Access layer — an admin who signs
  in to one gets a session usable by the other, nothing to build.
- **Cross-app order visibility in linekeep**: both apps already key people by
  normalized phone number (linekeep's `customers.phone`, orderkeep's
  `customers.phone`). A small read-only endpoint —
  `GET /v1/partner/orders?phone=<e164>` on orderkeep, called from linekeep's
  customer sidebar, authenticated by a shared service-to-service secret (new
  Worker secret on both sides, not a user credential) — would let linekeep
  show "Orders" inline on a customer. No shared database, no shared
  deployment; just one small authenticated API call between two independent
  Workers.
- Keep phone-number normalization consistent between the two codebases (same
  normalization function/rules) so this join key never silently diverges.

## Repo layout

```
orderkeep/
  server/
    src/
      modules/
        auth/          customer OTP + session + CSRF
        settings/       encrypted config, feature switches
        whatsapp/       Cloud API client
        activity/       append-only log
        catalog/        products, price tiers
        orders/         orders, negotiation requests, documents
        payments/       provider interface + Razorpay impl
      index.ts
    migrations/
    scripts/setup.ts
    wrangler.example.jsonc
    .dev.vars.example
  storefront/            static PWA (manifest, service worker, assets)
  docs/
    PLAN.md              this file
    SETUP.md
    API_CONTRACT.md
  README.md
  LICENSE
  CONTRIBUTING.md
  SECURITY.md
```

## Roadmap

| Phase | Scope |
|---|---|
| 0 | Repo scaffold, licensing, docs shell (this commit) |
| 1 | Ported auth/settings/activity/WhatsApp modules + Access setup script |
| 2 | Catalog + price tiers + customer invite flow |
| 3 | Orders: cart, checkout (online payment), order history |
| 4 | Admin: order queue, status/tracking updates, document uploads |
| 5 | Price negotiation requests, admin-only credit orders |
| 6 | Notifications: email + WhatsApp + web push on order events |
| 7 | Hardening, first real deployment (Eldermarketings) |

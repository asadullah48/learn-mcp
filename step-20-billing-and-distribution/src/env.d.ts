// Secrets are not in wrangler.jsonc, so `wrangler types` only sees them when
// a .dev.vars file exists. Declaring them here keeps `npm run typecheck`
// working on a fresh clone too.
interface Secrets {
  BETTER_AUTH_SECRET: string;
  // Step 16+: seals confirmations. Optional in the type ON PURPOSE: when it is
  // missing, destructive tools refuse instead of running unconfirmed.
  CONFIRM_HMAC_KEY?: string;
  // Step 20: Stripe test-mode keys (`sk_test_...` and `whsec_...`).
  // Webhook verification is fail-closed when STRIPE_WEBHOOK_SECRET is missing.
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
}
interface Env extends Secrets {}
declare namespace Cloudflare {
  interface Env extends Secrets {}
}

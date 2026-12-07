// Secrets are not in wrangler.jsonc, so `wrangler types` only sees them when
// a .dev.vars file exists. Declaring them here keeps `npm run typecheck`
// working on a fresh clone too.
interface Secrets {
  BETTER_AUTH_SECRET: string;
  // Step 16: seals confirmations. Optional in the type ON PURPOSE: when it is
  // missing, destructive tools refuse instead of running unconfirmed.
  CONFIRM_HMAC_KEY?: string;
}
interface Env extends Secrets {}
declare namespace Cloudflare {
  interface Env extends Secrets {}
}

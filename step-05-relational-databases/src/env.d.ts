// Secrets are not in wrangler.jsonc, so `wrangler types` only sees them when
// a .dev.vars file exists. Declaring them here keeps `npm run typecheck`
// working on a fresh clone too.
interface Secrets {
  BETTER_AUTH_SECRET: string;
  DATABASE_URL: string;
}
interface Env extends Secrets {}
declare namespace Cloudflare {
  interface Env extends Secrets {}
}

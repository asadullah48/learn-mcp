import * as z from "zod";

/**
 * Step 20: the two things this server needs from Stripe, with plain fetch
 * and Web Crypto (no Stripe SDK, so nothing extra to bundle):
 *
 *   1. createCheckoutLink(): a Stripe Checkout page for one plan. The user
 *      pays on Stripe's own page, outside the chat, so no card number ever
 *      passes through the model or this server.
 *   2. verifyWebhook(): checks the Stripe-Signature header, so only Stripe
 *      can change a company's plan.
 *
 * The company that pays is the company from the VERIFIED token: the caller
 * passes the tenant context, never a tool argument. It goes into the
 * Checkout metadata here, and the webhook reads it back from there.
 */

export const STRIPE_API = "https://api.stripe.com/v1";
/** How old a signed webhook may be (Stripe's own default tolerance). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

export class StripeError extends Error {}

export interface CheckoutRequest {
  secretKey: string;
  priceId: string;
  plan: "pro" | "team";
  /** From the tenant context only. */
  tenant: { orgId: string; userId: string };
  /** This Worker's public origin (BETTER_AUTH_URL), for the return pages. */
  origin: string;
  /** For tests; the Worker uses the global fetch. */
  fetcher?: typeof fetch;
}

/** The form fields sent to Stripe (exported so a test can check them). */
export function checkoutForm(req: Omit<CheckoutRequest, "secretKey" | "fetcher">): URLSearchParams {
  const f = new URLSearchParams();
  f.set("mode", "subscription");
  f.set("line_items[0][price]", req.priceId);
  f.set("line_items[0][quantity]", "1");
  f.set("success_url", `${req.origin}/billing/done`);
  f.set("cancel_url", `${req.origin}/billing/cancelled`);
  f.set("client_reference_id", req.tenant.orgId);
  f.set("metadata[org_id]", req.tenant.orgId);
  f.set("metadata[plan]", req.plan);
  f.set("metadata[started_by]", req.tenant.userId);
  // The subscription carries the company too, so its later events
  // (cancelled, unpaid) say which company they are for.
  f.set("subscription_data[metadata][org_id]", req.tenant.orgId);
  f.set("subscription_data[metadata][plan]", req.plan);
  return f;
}

export async function createCheckoutLink(req: CheckoutRequest): Promise<string> {
  const res = await (req.fetcher ?? fetch)(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${req.secretKey}`, "content-type": "application/x-www-form-urlencoded" },
    body: checkoutForm(req),
  });
  const body = (await res.json().catch(() => ({}))) as { url?: unknown; error?: { message?: string } };
  if (!res.ok) throw new StripeError(`Stripe refused the Checkout request (${res.status}): ${body.error?.message ?? "no message"}`);
  // Only ever hand the user a real Stripe Checkout page.
  if (typeof body.url !== "string" || !body.url.startsWith("https://checkout.stripe.com/")) throw new StripeError("Stripe returned no Checkout link.");
  return body.url;
}

// ---------- webhook ----------

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stripe's v1 signature: HMAC-SHA256 of "<timestamp>.<raw body>" with the endpoint secret. */
export async function stripeSignature(payload: string, secret: string, timestamp: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
}

function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  // Constant time: how much of a guessed signature is right never shows in timing.
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

/**
 * True only if the header holds a v1 signature of THIS body by THIS secret,
 * made less than 5 minutes ago. Must be called with the raw body text,
 * before any JSON parsing, or the bytes would not match.
 */
export async function verifyWebhook(rawBody: string, header: string | null, secret: string, now: number = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isInteger(t) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - t) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const expected = await stripeSignature(rawBody, secret, t);
  return signatures.some((s) => sameText(s, expected));
}

/** The parts of a Stripe event this server reads. Everything else is ignored. */
export const StripeEvent = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,100}$/),
  type: z.string().max(100),
  /** When Stripe created the event (Unix seconds); events can arrive out of order. */
  created: z.number().int().nonnegative().optional(),
  data: z.object({
    object: z.object({
      customer: z.string().max(100).nullish(),
      payment_status: z.string().max(40).nullish(),
      status: z.string().max(40).nullish(),
      metadata: z.record(z.string(), z.string()).nullish(),
    }),
  }),
});
export type StripeEvent = z.infer<typeof StripeEvent>;

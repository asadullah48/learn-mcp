import type { Client } from "pg";
import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant, lookupRoute } from "./db";
import { StripeEvent, verifyWebhook } from "./stripe";
import { tenantKey, type TenantContext } from "./tenant";
import type { BillingSnapshot, PlanChange } from "./company-billing";

/**
 * Step 20: plans, the monthly limit on every tool call, and the Stripe webhook.
 *
 *   - PLANS is the price list. The same numbers are in the plans table
 *     (db/migrations/0014_billing.sql), so reports in Neon agree with the code.
 *   - Every tool call is counted against the company's monthly limit in its
 *     CompanyBilling Durable Object (meterEveryTool), BEFORE the tool runs.
 *   - Only a verified Stripe webhook changes a company's plan.
 */

export type PlanId = "free" | "pro" | "team";

export const PLANS: Record<PlanId, { title: string; monthlyToolCalls: number; priceUsdMonth: number }> = {
  free: { title: "Free", monthlyToolCalls: 1000, priceUsdMonth: 0 },
  pro: { title: "Pro", monthlyToolCalls: 20000, priceUsdMonth: 29 },
  team: { title: "Team", monthlyToolCalls: 100000, priceUsdMonth: 99 },
};

/** Tools that never count, so a company at its limit can still see its plan and upgrade. */
export const UNMETERED_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);

/**
 * The ONLY way the server reaches a CompanyBilling object: by a name built
 * from the verified company id ("org:<orgId>:billing"). No tool input can
 * choose it, so no company can spend or see another company's usage.
 */
export function billingFor(env: Env, tenant: Pick<TenantContext, "orgId">) {
  return env.COMPANY_BILLING.getByName(tenantKey(tenant, "billing"));
}

function refused(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }], structuredContent: { refused: "monthly_limit" } };
}

/**
 * Wraps every tool registered AFTER this call (like auditEveryTool): one call
 * is counted before the tool runs, and over the limit the tool does not run.
 * If the counter can't be reached, the call is refused too (fail closed), so
 * an outage never turns into free unlimited use.
 */
export function meterEveryTool(server: McpServer, env: Env, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) =>
    register(name, config, async (...args: unknown[]) => {
      if (UNMETERED_TOOLS.has(name)) return cb(...args);
      let meter;
      try {
        meter = await billingFor(env, tenant).meter();
      } catch (err) {
        console.error(`org:${tenant.orgId} request:${tenant.requestId} billing meter failed:`, err instanceof Error ? err.message : String(err));
        return refused("The server could not check this company's monthly usage just now, so nothing was done. Try again in a moment.");
      }
      if (!meter.allowed) {
        return refused(
          `Monthly limit reached: the ${PLANS[meter.plan].title} plan includes ${meter.limit} tool calls a month and this company has used them all, so nothing was done. ` +
            `The count starts again on ${meter.resetsOn}. Call get_my_plan to see the plans; a company admin can upgrade with upgrade_plan.`,
        );
      }
      return cb(...args);
    });
}

/**
 * For queued work (imports, report runs) right before it writes: is the
 * company still within its CURRENT plan's monthly limit? This only reads the
 * counter; the tool call that started the work was already counted. A
 * cancellation drops the plan to Free, so work queued under Pro stops here.
 * Returns null when the work may go on, else the reason to record.
 */
export async function overPlanReason(env: Env, tenant: Pick<TenantContext, "orgId">): Promise<string | null> {
  const s = await billingFor(env, tenant).getSnapshot();
  if (s.used < s.limit) return null;
  const why = s.status === "canceled" ? `this company's plan changed to ${PLANS[s.plan].title}` : `this company is on the ${PLANS[s.plan].title} plan`;
  return `Stopped: ${why}, and this month's ${s.limit} tool calls are used up (the count starts again on ${s.resetsOn}). A company admin can upgrade with upgrade_plan.`;
}

// ---------- the Neon record ----------

/** Copies the company's billing state into Neon (company_billing). Idempotent. */
export async function saveBillingRecord(db: Client, orgId: string, s: BillingSnapshot, eventId: string): Promise<void> {
  await db.query(
    `insert into company_billing (org_id, plan, status, stripe_customer_id, last_event_id, updated_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (org_id) do update
       set plan = excluded.plan, status = excluded.status,
           stripe_customer_id = coalesce(excluded.stripe_customer_id, company_billing.stripe_customer_id),
           last_event_id = excluded.last_event_id, updated_at = now()`,
    [orgId, s.plan, s.status, s.stripeCustomerId, eventId],
  );
}

// ---------- the Stripe webhook ----------

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isPlan = (p: unknown): p is PlanId => p === "free" || p === "pro" || p === "team";

/** Which company and which change an event asks for, or null to ignore it. */
export function planChangeFromEvent(event: StripeEvent): { orgId: string; change: PlanChange } | null {
  const o = event.data.object;
  const orgId = o.metadata?.org_id;
  if (!orgId || !ORG_ID.test(orgId)) return null;
  const customer = o.customer && /^cus_[A-Za-z0-9]{1,64}$/.test(o.customer) ? o.customer : null;
  if (event.type === "checkout.session.completed") {
    const plan = o.metadata?.plan;
    if (!isPlan(plan) || plan === "free") return null;
    if (o.payment_status !== "paid" && o.payment_status !== "no_payment_required") return null;
    return { orgId, change: { plan, status: "active", stripeCustomerId: customer } };
  }
  if (event.type === "customer.subscription.deleted") {
    return { orgId, change: { plan: "free", status: "canceled", stripeCustomerId: customer } };
  }
  // shortcut: other events (subscription.updated, invoice.*) are ignored; handle
  // plan switches and failed payments there when the product needs them.
  return null;
}

async function companyExists(env: Env, orgId: string): Promise<boolean> {
  return (await env.AUTH_DB.prepare(`SELECT "id" FROM "organization" WHERE "id" = ?`).bind(orgId).first()) !== null;
}

/**
 * POST /stripe/webhook. No person is behind this request, so it runs under a
 * service identity ("service:stripe-webhook") with one narrow right: set the
 * plan of the company named in metadata the SERVER wrote at Checkout.
 *
 *   503  STRIPE_WEBHOOK_SECRET missing (fail closed; Stripe retries later)
 *   401  missing, wrong or expired signature (nothing is read or changed)
 *   400  signed, but not an event we can read
 *   200  applied, a replay (nothing changed), or ignored
 */
export async function handleStripeWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return new Response("billing webhook not configured", { status: 503 });
  const raw = await request.text();
  if (raw.length > 64_000) return new Response("payload too large", { status: 413 });
  if (!(await verifyWebhook(raw, request.headers.get("stripe-signature"), secret))) {
    return new Response("invalid signature", { status: 401 });
  }
  let event: StripeEvent;
  try {
    event = StripeEvent.parse(JSON.parse(raw));
  } catch {
    return new Response("unreadable event", { status: 400 });
  }
  const audit = (outcome: string, orgId?: string) =>
    console.log(JSON.stringify({ type: "audit", at: new Date().toISOString(), actor: "service:stripe-webhook", org: orgId ?? null, tool: "stripe.webhook", event: event.type, outcome }));

  const target = planChangeFromEvent(event);
  if (!target) {
    audit("ignored");
    return Response.json({ received: true, ignored: true });
  }
  // The metadata is ours (signed by Stripe, set by createCheckoutLink), but
  // re-check the company still exists before changing anything for it.
  if (!(await companyExists(env, target.orgId))) {
    audit("unknown_company", target.orgId);
    return Response.json({ received: true, ignored: true });
  }
  const { applied, snapshot } = await billingFor(env, { orgId: target.orgId }).applyEvent(event.id, target.change, event.created);
  audit(applied ? "applied" : "duplicate", target.orgId);

  // The Durable Object is what every tool call checks; Neon keeps the record.
  // shortcut: the Neon copy is written after the reply and only logged if it
  // fails (the next event rewrites it); move it to a queue with retries if
  // reports need it exact.
  const requestId = crypto.randomUUID();
  ctx.waitUntil(
    forTenant(env, { orgId: target.orgId, requestId, route: () => lookupRoute(env, target.orgId, requestId) }, (db) =>
      saveBillingRecord(db, target.orgId, snapshot, event.id),
    ).catch((err: unknown) => console.error(`org:${target.orgId} billing record not saved:`, err instanceof Error ? err.message : String(err))),
  );
  return Response.json({ received: true, duplicate: !applied, plan: snapshot.plan });
}

import { DurableObject } from "cloudflare:workers";
import { PLANS, type PlanId } from "./billing";

/**
 * Step 20: CompanyBilling, ONE Durable Object per company, named
 * "org:<orgId>:billing" from the verified company id (see billingFor() in
 * src/billing.ts). It holds the company's plan and this month's usage.
 *
 * Why a Durable Object and not a Neon counter: every tool call is metered, so
 * the counter is hit on every request. All calls for one company reach this
 * one object and its methods run one at a time, so two simultaneous calls can
 * never both take the last free call of the month. Neon keeps the billing
 * RECORD (company_billing); this object is the strongly consistent counter.
 */

export interface BillingSnapshot {
  plan: PlanId;
  status: "active" | "canceled";
  stripeCustomerId: string | null;
  /** The month being counted, UTC, "YYYY-MM". */
  month: string;
  used: number;
  limit: number;
  /** First day of next month (UTC), when the counter starts again. */
  resetsOn: string;
}

export interface MeterResult extends BillingSnapshot {
  allowed: boolean;
}

/** A change a verified Stripe webhook asks for. */
export interface PlanChange {
  plan: PlanId;
  status: "active" | "canceled";
  stripeCustomerId: string | null;
}

interface Stored {
  plan: PlanId;
  status: "active" | "canceled";
  stripeCustomerId: string | null;
  month: string;
  used: number;
  /** Stripe's "created" time (seconds) of the newest event applied, to spot late arrivals. */
  lastEventCreated?: number;
}

export function monthOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

function nextMonthStart(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

export class CompanyBilling extends DurableObject<Env> {
  private async load(now: number): Promise<Stored> {
    const s = (await this.ctx.storage.get<Stored>("billing")) ?? { plan: "free", status: "active", stripeCustomerId: null, month: monthOf(now), used: 0 };
    // A new month starts a new count; the plan stays.
    if (s.month !== monthOf(now)) return { ...s, month: monthOf(now), used: 0 };
    return s;
  }

  private snapshot({ lastEventCreated: _ignored, ...s }: Stored): BillingSnapshot {
    return { ...s, limit: PLANS[s.plan].monthlyToolCalls, resetsOn: nextMonthStart(s.month) };
  }

  /** The plan and usage, without counting anything (get_my_plan). */
  async getSnapshot(now: number = Date.now()): Promise<BillingSnapshot> {
    return this.snapshot(await this.load(now));
  }

  /**
   * Counts one tool call if the company is under its monthly limit.
   * Nothing between the read and the write awaits anything outside this
   * object, so the check and the update are one step.
   */
  async meter(now: number = Date.now()): Promise<MeterResult> {
    const s = await this.load(now);
    const limit = PLANS[s.plan].monthlyToolCalls;
    if (s.used >= limit) {
      await this.ctx.storage.put("billing", s);
      return { ...this.snapshot(s), allowed: false };
    }
    s.used += 1;
    await this.ctx.storage.put("billing", s);
    return { ...this.snapshot(s), allowed: true };
  }

  /**
   * Applies a verified Stripe event at most once. A replayed event id (Stripe
   * retries, or an attacker resending a captured request within the
   * signature's 5 minutes) changes nothing and returns applied: false.
   * Stripe does not promise order either: an event created BEFORE the newest
   * one applied (an old "paid" arriving after "cancelled") is recorded as seen
   * and changes nothing.
   * shortcut: seen event ids are kept forever; a company gets few billing
   * events, so this stays small. Prune ids older than 30 days if that changes.
   */
  async applyEvent(eventId: string, change: PlanChange, created?: number, now: number = Date.now()): Promise<{ applied: boolean; snapshot: BillingSnapshot }> {
    const seenKey = `event:${eventId}`;
    const s = await this.load(now);
    if (await this.ctx.storage.get(seenKey)) return { applied: false, snapshot: this.snapshot(s) };
    if (created !== undefined && s.lastEventCreated !== undefined && created < s.lastEventCreated) {
      await this.ctx.storage.put(seenKey, now);
      return { applied: false, snapshot: this.snapshot(s) };
    }
    if (created !== undefined) s.lastEventCreated = created;
    s.plan = change.plan;
    s.status = change.status;
    s.stripeCustomerId = change.stripeCustomerId ?? s.stripeCustomerId;
    await this.ctx.storage.put({ billing: s, [seenKey]: now });
    return { applied: true, snapshot: this.snapshot(s) };
  }
}

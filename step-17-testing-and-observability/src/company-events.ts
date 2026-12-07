import { DurableObject } from "cloudflare:workers";
import type { EventName } from "./events";

/**
 * Step 15: CompanyEvents, ONE Durable Object per company, named
 * "org:<orgId>" with tenantObjectName(tenant, "company") from the VERIFIED
 * company. It keeps that company's webhook subscriptions, and which events
 * each subscription has already received.
 *
 * Why per company and not per user (see NOTES.md for the full trade-off):
 * sales.threshold_reached is a company-wide event, so delivery must find every
 * subscriber in the company. One object per company is one place to look. The
 * cost: it holds every member's subscriptions, so each one records its owner
 * (userId), only the owner can change it, and the queue consumer re-checks the
 * owner's membership before each delivery.
 *
 * It is NOT a business database: events themselves live in Neon (the outbox).
 * Its methods run one at a time, so two subscribe calls can't both pass the
 * "at most 10 per user" check.
 */

export interface Subscription {
  id: string;
  userId: string;
  name: EventName;
  url: string;
  /** The client's whsec_ secret. Needed to sign every delivery, so it is kept here and never shown again. */
  secret: string;
  verified: boolean;
  createdAt: number;
  /** ms since 1970. Past it, the subscription is ignored and removed. */
  expiresAt: number;
  /** Failed deliveries in a row. At MAX_FAILURES the subscription is dropped. */
  failures: number;
}

export const MAX_SUBSCRIPTIONS_PER_USER = 10;
export const MAX_FAILURES = 12;
const DELIVERED_KEEP = 200; // event ids remembered per subscription, for deduplication

export class CompanyEvents extends DurableObject<Env> {
  private async all(): Promise<Subscription[]> {
    return (await this.ctx.storage.get<Subscription[]>("subs")) ?? [];
  }

  private async save(subs: Subscription[]): Promise<void> {
    await this.ctx.storage.put("subs", subs);
  }

  /**
   * Adds a subscription, or refreshes the existing one with the same
   * identity (user, url, event name): the spec's "subscribe again to refresh".
   */
  async subscribe(input: Omit<Subscription, "id" | "verified" | "createdAt" | "failures">): Promise<{ ok: true; sub: Subscription; created: boolean } | { ok: false; error: string }> {
    const subs = (await this.all()).filter((s) => s.expiresAt > Date.now());
    const same = subs.find((s) => s.userId === input.userId && s.url === input.url && s.name === input.name);
    if (same) {
      // A new secret means the receiver changed: it must prove itself again.
      if (same.secret !== input.secret) same.verified = false;
      Object.assign(same, { secret: input.secret, expiresAt: input.expiresAt, failures: 0 });
      await this.save(subs);
      return { ok: true, sub: same, created: false };
    }
    if (subs.filter((s) => s.userId === input.userId).length >= MAX_SUBSCRIPTIONS_PER_USER) {
      return { ok: false, error: `You already have ${MAX_SUBSCRIPTIONS_PER_USER} event subscriptions. Remove one with events/unsubscribe first.` };
    }
    const sub: Subscription = { ...input, id: `sub_${crypto.randomUUID().replaceAll("-", "")}`, verified: false, createdAt: Date.now(), failures: 0 };
    subs.push(sub);
    await this.save(subs);
    return { ok: true, sub, created: true };
  }

  async markVerified(id: string): Promise<void> {
    const subs = await this.all();
    const s = subs.find((x) => x.id === id);
    if (s) {
      s.verified = true;
      await this.save(subs);
    }
  }

  /** Removes the caller's OWN subscription. Another member's is never touched. */
  async unsubscribe(userId: string, name: EventName, url: string): Promise<boolean> {
    const subs = await this.all();
    const keep = subs.filter((s) => !(s.userId === userId && s.name === name && s.url === url));
    if (keep.length === subs.length) return false;
    await this.save(keep);
    for (const s of subs) if (!keep.includes(s)) await this.ctx.storage.delete(`delivered:${s.id}`);
    return true;
  }

  async remove(id: string): Promise<void> {
    await this.save((await this.all()).filter((s) => s.id !== id));
    await this.ctx.storage.delete(`delivered:${id}`);
  }

  /** Live, verified subscriptions for one event. Expired ones are dropped on the way. */
  async forEvent(name: EventName): Promise<Subscription[]> {
    const subs = await this.all();
    const live = subs.filter((s) => s.expiresAt > Date.now());
    if (live.length !== subs.length) await this.save(live);
    return live.filter((s) => s.name === name && s.verified);
  }

  /** The caller's own subscriptions, without secrets. */
  async listMine(userId: string): Promise<Array<Omit<Subscription, "secret">>> {
    return (await this.all()).filter((s) => s.userId === userId && s.expiresAt > Date.now()).map(({ secret: _secret, ...rest }) => rest);
  }

  /** Deduplication: true when this subscription already received this event. */
  async wasDelivered(id: string, eventId: string): Promise<boolean> {
    return ((await this.ctx.storage.get<string[]>(`delivered:${id}`)) ?? []).includes(eventId);
  }

  async recordDelivery(id: string, eventId: string, ok: boolean): Promise<{ dropped: boolean }> {
    const subs = await this.all();
    const s = subs.find((x) => x.id === id);
    if (!s) return { dropped: true };
    if (ok) {
      const seen = (await this.ctx.storage.get<string[]>(`delivered:${id}`)) ?? [];
      if (!seen.includes(eventId)) seen.push(eventId);
      await this.ctx.storage.put(`delivered:${id}`, seen.slice(-DELIVERED_KEEP));
      s.failures = 0;
      await this.save(subs);
      return { dropped: false };
    }
    s.failures += 1;
    if (s.failures >= MAX_FAILURES) {
      await this.remove(id);
      return { dropped: true };
    }
    await this.save(subs);
    return { dropped: false };
  }
}

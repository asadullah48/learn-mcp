import { DurableObject } from "cloudflare:workers";

/**
 * Step 11: UserState, ONE Durable Object per signed-in user in a company.
 *
 * Its name is tenantObjectName(tenant) = "org:<orgId>:user:<userId>", built
 * only from the verified token (see userState() in src/user-state-client.ts),
 * so the same user in two companies gets two separate objects, and no tool
 * input can choose an object.
 *
 * It holds small state that must be exactly right for one user:
 *   - a draft order, built over several messages (add_to_draft ... submit_draft)
 *   - a rate-limit log: the times of this user's recent write-tool calls
 * All requests for one name reach this one object, and its methods run one
 * at a time, so two simultaneous calls can never both see "19 calls so far".
 *
 * It is NOT a business database: a submitted order goes to Neon, and the
 * draft is deleted. The /mcp handler itself stays stateless (createMcpHandler).
 */

export interface DraftItem {
  product: string;
  quantity: number;
}

export interface Draft {
  customer: string | null;
  city: string | null;
  items: DraftItem[];
  updatedAt: number; // ms since 1970
}

export interface RateResult {
  allowed: boolean;
  /** Calls used in the current minute, including this one when allowed. */
  used: number;
  limit: number;
  /** When not allowed: whole seconds until the oldest call leaves the window. */
  retryAfterSeconds: number;
}

export const RATE_LIMIT = 20; // write-tool calls ...
export const RATE_WINDOW_MS = 60_000; // ... per minute, per user
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // drafts untouched for a day are cleared
export const MAX_DRAFT_ITEMS = 20; // the same limit create_order has

export class UserState extends DurableObject<Env> {
  /**
   * Records one write-tool call if the user is under the limit. A sliding
   * window: the times of the calls in the last minute are kept in storage.
   * Nothing here awaits anything outside this object between reading and
   * writing the log, so the check and the update happen as one step.
   */
  async takeWriteToken(now: number = Date.now()): Promise<RateResult> {
    const log = ((await this.ctx.storage.get<number[]>("writes")) ?? []).filter((t) => t > now - RATE_WINDOW_MS);
    if (log.length >= RATE_LIMIT) {
      const retryAfterSeconds = Math.max(1, Math.ceil((log[0] + RATE_WINDOW_MS - now) / 1000));
      await this.ctx.storage.put("writes", log);
      return { allowed: false, used: log.length, limit: RATE_LIMIT, retryAfterSeconds };
    }
    log.push(now);
    await this.ctx.storage.put("writes", log);
    return { allowed: true, used: log.length, limit: RATE_LIMIT, retryAfterSeconds: 0 };
  }

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  /**
   * Adds a product (or more of one already in the draft), and sets the
   * customer when given. The product and customer names are checked against
   * Neon only at submit time, where create_order checks them anyway.
   */
  async addToDraft(
    change: { customer?: string; city?: string; product?: string; quantity?: number },
    now: number = Date.now(),
  ): Promise<{ draft: Draft } | { error: string }> {
    // A plain { error } result, not a thrown error: it crosses the Durable
    // Object call unchanged and the tool can show it to the model as it is.
    const draft = (await this.getDraft()) ?? { customer: null, city: null, items: [], updatedAt: now };
    if (change.customer !== undefined) {
      draft.customer = change.customer;
      draft.city = change.city ?? null;
    }
    if (change.product !== undefined) {
      const quantity = change.quantity ?? 1;
      const line = draft.items.find((i) => i.product.toLowerCase() === change.product!.toLowerCase());
      if (line) {
        if (line.quantity + quantity > 10000) return { error: `${line.product} would have more than 10000 units. Use a smaller quantity.` };
        line.quantity += quantity;
      } else {
        if (draft.items.length >= MAX_DRAFT_ITEMS) return { error: `A draft can hold at most ${MAX_DRAFT_ITEMS} products. Submit it or clear it first.` };
        draft.items.push({ product: change.product, quantity });
      }
    }
    draft.updatedAt = now;
    await this.ctx.storage.put("draft", draft);
    // (Re)set the clean-up timer: one day after this change.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { draft };
  }

  /**
   * Clears the draft. When `onlyIfUpdatedAt` is given (submit_draft does this),
   * it clears only if nobody changed the draft since it was read, so an item
   * added while the order was being saved is not thrown away silently.
   */
  async clearDraft(onlyIfUpdatedAt?: number): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft) return false;
    if (onlyIfUpdatedAt !== undefined && draft.updatedAt !== onlyIfUpdatedAt) return false;
    await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  /**
   * Runs when the timer set in addToDraft fires. If the draft is still
   * untouched after a day, it is deleted; if it was changed since, the timer
   * is set again for one day after that change. When no requests arrive,
   * the object sleeps and costs nothing; the alarm wakes it.
   */
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const due = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() >= due) await this.ctx.storage.delete("draft");
    else await this.ctx.storage.setAlarm(due);
  }
}

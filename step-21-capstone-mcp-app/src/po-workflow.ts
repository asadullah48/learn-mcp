import { NonRetryableError } from "cloudflare:workflows";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { DecisionPayload, DeliveryPayload, PoParams } from "./purchase-orders";

/**
 * The purchase-order approval Workflow (one instance per order).
 *
 * Each `step.do` is a named, saved step: if the Worker restarts, the run
 * starts again from the top, and every finished step returns its saved value
 * instead of running again. So `run()` only combines step results and makes
 * no database calls outside a step. Waiting (for a manager, for the goods)
 * uses step.waitForEvent, which costs no CPU while the order sits for days.
 *
 * The step code lives in src/purchase-orders.ts and is loaded with import(),
 * for the same bundling reason as src/index.ts.
 */
export type PoOutcome = "received" | "rejected" | "expired" | "invalid" | "refused";

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoParams> {
  async run(event: Readonly<WorkflowEvent<PoParams>>, step: WorkflowStep): Promise<{ status: PoOutcome }> {
    const po = await import("./purchase-orders");
    const p = event.payload;
    if (!po.isPoParams(p)) throw new NonRetryableError("Bad purchase order params");

    // 1. A real order of this company and user, who is still a member?
    const check = await step.do("check the order", po.STEP_RETRIES, () => po.checkOrder(this.env, p));
    if (!check.ok) return { status: check.status };

    // 2 and 3. Wait for a manager's decision. An event from someone who is not
    // a manager NOW is ignored, and the run keeps waiting (a few times at most).
    let decided: "approved" | "rejected" | null = null;
    for (let i = 1; i <= po.MAX_REFUSED_EVENTS && decided === null; i++) {
      let decision: DecisionPayload;
      try {
        const ev = await step.waitForEvent<DecisionPayload>(`wait for decision ${i}`, { type: po.DECISION_EVENT, timeout: po.DECISION_TIMEOUT });
        if (!po.isDecision(ev.payload)) continue;
        decision = ev.payload;
      } catch {
        break; // no decision in time
      }
      const outcome = await step.do(`apply decision ${i}`, po.STEP_RETRIES, () => po.applyDecision(this.env, p, decision));
      if (outcome !== "ignored") decided = outcome;
    }
    if (decided === null) {
      await step.do("expire undecided", po.STEP_RETRIES, () => po.expireUndecided(this.env, p));
      return { status: "expired" };
    }
    if (decided === "rejected") return { status: "rejected" };

    // 4 and 5. Wait for the delivery. Each period without one records a
    // reminder on the order; after the last reminder the order expires.
    const period = `${check.reminderDays} days` as const;
    let reminders = 0;
    let refused = 0;
    for (let wait = 1; reminders < po.MAX_REMINDERS; wait++) {
      let delivery: DeliveryPayload | null = null;
      try {
        const ev = await step.waitForEvent<DeliveryPayload>(`wait for delivery ${wait}`, { type: po.DELIVERY_EVENT, timeout: period });
        if (po.isDelivery(ev.payload)) delivery = ev.payload;
      } catch {
        reminders++;
        const n = reminders;
        await step.do(`reminder ${n}`, po.STEP_RETRIES, () => po.recordReminder(this.env, p, n));
        continue;
      }
      if (!delivery) continue;
      const d = delivery;
      const received = await step.do(`receive ${wait}`, po.STEP_RETRIES, () => po.receiveOrder(this.env, p, d));
      if (received === "received") return { status: "received" };
      if (++refused >= po.MAX_REFUSED_EVENTS) break;
    }
    await step.do("expire undelivered", po.STEP_RETRIES, () => po.expireUndelivered(this.env, p));
    return { status: "expired" };
  }
}

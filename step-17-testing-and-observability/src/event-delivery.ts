import { backgroundTenant, isEnvelope, UUID } from "./background";
import { forTenant } from "./db";
import { loadEvent } from "./events";
import { currentRole } from "./identity";
import { withSpan } from "./observability";
import { tenantEnvelope, tenantObjectName, type TenantContext, type TenantEnvelope } from "./tenant";
import { checkWebhookUrl, postWebhook, WebhookUrlError } from "./webhook";

/**
 * Step 15: from the outbox to the subscribers, through a queue.
 *
 *   create_order commits (order + outbox row, one transaction)
 *     -> publishPending(): marks waiting rows queued, sends their ids to the
 *        EVENTS queue. If this fails, the rows stay in the outbox and the
 *        next publishPending() (the next order, or a subscribe call) sends
 *        them; events/poll and list_recent_events read the outbox directly,
 *        so they never miss one.
 *     -> the queue consumer (processEventMessage) delivers a signed webhook to
 *        each verified subscriber in THE SAME COMPANY, then sets published_at.
 *
 * A slow or broken webhook receiver never slows create_order: the tool only
 * writes a row and sends a small queue message.
 */

/** The ONLY way the server reaches a company's CompanyEvents object. */
export function companyEvents(env: Env, tenant: Pick<TenantContext, "orgId" | "userId">) {
  return env.COMPANY_EVENTS.getByName(tenantObjectName(tenant, "company"));
}

export interface EventMessage {
  envelope: TenantEnvelope;
  eventId: string;
}

export function isEventMessage(body: unknown): body is EventMessage {
  const m = body as EventMessage;
  return Boolean(m && isEnvelope(m.envelope) && typeof m.eventId === "string" && UUID.test(m.eventId));
}

/** A row queued this long ago and still not published is sent again. */
const REQUEUE_AFTER = "5 minutes";
const PUBLISH_BATCH = 50;

/**
 * Sends this company's waiting events to the queue. Never throws: the tool
 * that called it has already committed its change, and the outbox keeps the
 * events safe, so a failure here is only logged.
 */
export async function publishPending(env: Env, tenant: TenantContext): Promise<number> {
  try {
    const ids = await forTenant(env, tenant, async (db) => {
      const { rows } = await db.query<{ event_id: string }>(
        `update event_outbox set queued_at = now()
          where org_id = $1 and seq in (
                select seq from event_outbox
                 where org_id = $1 and published_at is null
                   and (queued_at is null or queued_at < now() - $2::interval)
                 order by seq limit $3 for update skip locked)
          returning event_id::text as event_id`,
        [tenant.orgId, REQUEUE_AFTER, PUBLISH_BATCH],
      );
      return rows.map((r) => r.event_id);
    });
    if (ids.length === 0) return 0;
    const envelope = tenantEnvelope(tenant);
    try {
      await withSpan(
        "queue.event_send",
        tenant,
        () => env.EVENTS.sendBatch(ids.map((eventId) => ({ body: { envelope, eventId } satisfies EventMessage }))),
        { count: ids.length },
      );
    } catch (err) {
      // Put them back so the next call sends them at once, not in 5 minutes.
      await forTenant(env, tenant, (db) =>
        db.query(`update event_outbox set queued_at = null where org_id = $1 and event_id = any($2::uuid[])`, [tenant.orgId, ids]),
      ).catch(() => {});
      throw err;
    }
    return ids.length;
  } catch (err) {
    console.error(`org:${tenant.orgId} request:${tenant.requestId} publishing events failed (they stay in the outbox):`, err instanceof Error ? err.message : String(err));
    return 0;
  }
}

export type EventOutcome = "delivered" | "duplicate" | "invalid";

/**
 * The queue consumer for ONE event message. Throws only when a delivery
 * should be retried; the queue then brings the message back later.
 */
export async function processEventMessage(env: Env, body: unknown): Promise<EventOutcome> {
  if (!isEventMessage(body)) {
    console.error("event message with a bad shape was dropped");
    return "invalid";
  }
  const { envelope, eventId } = body;
  // The envelope only says WHICH company to look in. The event must exist in
  // that company (org_id = $1 under row-level security), so a message that
  // pairs company B with company A's event id finds nothing.
  const tenant = backgroundTenant(env, envelope, "member");
  const event = await forTenant(env, tenant, (db) => loadEvent(db, envelope.orgId, eventId));
  if (!event) {
    console.error(`org:${envelope.orgId} request:${envelope.requestId} event:${eventId} not found in this company; message dropped`);
    return "invalid";
  }
  // Deduplication, step 1: an event that was fully delivered is never sent
  // again, however many times its message arrives.
  if (event.published) return "duplicate";

  const store = companyEvents(env, tenant);
  // Only THIS company's object is asked, so only this company's subscribers
  // can ever receive the event.
  const subs = await store.forEvent(event.name);
  const payload = JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data, cursor: event.cursor });
  let retry = false;

  for (const sub of subs) {
    // Deduplication, step 2: a retried message skips subscribers that already got it.
    if (await store.wasDelivered(sub.id, event.eventId)) continue;

    // AUTHORITY AT RUN TIME: the subscriber may have been removed from the
    // company since they subscribed. Check NOW, right before sending.
    const role = await currentRole(env, envelope.orgId, sub.userId);
    if (role === null) {
      await store.remove(sub.id);
      console.warn(`org:${envelope.orgId} subscription ${sub.id} removed: its owner is no longer a member`);
      // Tell the receiver its subscription ended (a control body with no event data).
      await postWebhook(sub.url, sub.secret, sub.id, `term_${sub.id}`, JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } }));
      continue;
    }
    // The URL was checked at subscribe time; DNS can change, so check again.
    try {
      await checkWebhookUrl(sub.url);
    } catch (err) {
      if (!(err instanceof WebhookUrlError)) throw err;
      await store.remove(sub.id);
      console.warn(`org:${envelope.orgId} subscription ${sub.id} removed: ${err.message}`);
      continue;
    }
    const { result } = await withSpan("webhook.deliver", tenant, () =>
      postWebhook(sub.url, sub.secret, sub.id, `msg_${event.eventId.replaceAll("-", "")}_${sub.id.slice(4, 16)}`, payload),
    );
    if (result === "gone") {
      await store.remove(sub.id);
      continue;
    }
    const { dropped } = await store.recordDelivery(sub.id, event.eventId, result === "ok");
    if (result === "failed" && !dropped) retry = true;
  }

  if (retry) throw new Error(`event ${eventId}: some webhook deliveries failed; retrying`);
  await forTenant(env, tenant, (db) =>
    db.query(`update event_outbox set published_at = now() where org_id = $1 and event_id = $2`, [envelope.orgId, eventId]),
  );
  return "delivered";
}

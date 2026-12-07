import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "./db";
import { companyEvents } from "./event-delivery";
import { EVENT_DEFINITIONS, EVENT_NAMES, headCursor, MAX_POLL_EVENTS, NO_ARGUMENTS, pollEvents, type EventName } from "./events";
import type { TenantContext } from "./tenant";
import { userState } from "./user-state-client";
import { checkWebhookUrl, verifyEndpoint, webhookSecretBytes, WebhookUrlError } from "./webhook";

/**
 * Step 15: the MCP Events extension (io.modelcontextprotocol/events), served
 * by hand like step 14's Tasks (the server SDK 2.4.0 has no Events helper).
 *
 *   events/list         the two events, how they can be delivered, and their schemas
 *   events/poll         events after a cursor (delivery mode "poll")
 *   events/subscribe    a webhook subscription (delivery mode "webhook")
 *   events/unsubscribe  removes the caller's own webhook subscription
 *
 * Push (events/stream, a long-lived SSE stream) is NOT offered: this server
 * is stateless (createMcpHandler), and holding one stream per subscriber
 * would need a Durable Object to own each connection. A client that asks for
 * it gets -32601 (method not found), as the spec says, and events/list never
 * lists "push".
 *
 * Every method acts for the caller's company only, taken from the verified
 * token: there is no company argument, so a client can't ask for another
 * company's events.
 */

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

const Name = z.enum(EVENT_NAMES);
// Neither event takes arguments; an empty object (or none) is accepted.
const Args = z.object({}).strict().optional();

function unknownEvent(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown event. This server has: ${EVENT_NAMES.join(", ")}. Call events/list.`);
}

/** Subscriptions last 1 day unless the client asks for less or more (at most 7 days). */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 7 * DEFAULT_TTL_MS;
/** A polling client should come back after this long when there was nothing more. */
export const NEXT_POLL_MS = 5000;

export function registerEvents(server: McpServer, env: Env, tenant: TenantContext): void {
  const low = server.server;

  low.setRequestHandler("events/list", { params: z.object({ cursor: z.string().max(100).optional() }).passthrough() }, async () => ({
    resultType: "complete",
    events: EVENT_NAMES.map((name) => ({
      name,
      description: EVENT_DEFINITIONS[name].description,
      delivery: ["poll", "webhook"],
      inputSchema: NO_ARGUMENTS,
      payloadSchema: z.toJSONSchema(EVENT_DEFINITIONS[name].payload),
    })),
  }));

  low.setRequestHandler(
    "events/poll",
    {
      params: z.object({
        name: z.string().max(100),
        arguments: Args,
        cursor: z.string().max(40).nullable().optional(),
        maxAgeMs: z.number().int().min(0).max(30 * 24 * 60 * 60 * 1000).optional(),
        maxEvents: z.number().int().min(1).max(MAX_POLL_EVENTS).optional(),
      }),
    },
    async (params) => {
      const name = Name.safeParse(params.name);
      if (!name.success) throw unknownEvent();
      const cursor = params.cursor ?? null;
      if (cursor !== null && !/^\d{1,18}$/.test(cursor)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "That cursor is not valid. Use the cursor from the previous events/poll, or null to start again.");
      }
      const result = await forTenant(env, tenant, (db) =>
        pollEvents(db, tenant.orgId, name.data, cursor, params.maxEvents ?? 50, params.maxAgeMs ?? null),
      );
      return { resultType: "complete", ...result, nextPollMs: result.hasMore ? 0 : NEXT_POLL_MS };
    },
  );

  low.setRequestHandler(
    "events/subscribe",
    {
      params: z.object({
        name: z.string().max(100),
        arguments: Args,
        delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(2000), secret: z.string().max(200) }),
        cursor: z.string().max(40).nullable().optional(),
        maxAgeMs: z.number().int().min(0).optional(),
        ttlMs: z.number().int().min(60_000).nullable().optional(),
      }),
    },
    async (params) => {
      const name = Name.safeParse(params.name);
      if (!name.success) throw unknownEvent();
      if (!webhookSecretBytes(params.delivery.secret)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'delivery.secret must be "whsec_" followed by base64 of 24 to 64 random bytes.');
      }
      // Subscribing makes this server call out to a URL, so it counts
      // against the same per-user write limit as the write tools (step 11).
      const rate = await userState(env, tenant).takeWriteToken();
      if (!rate.allowed) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Rate limit reached. Try again in ${rate.retryAfterSeconds} seconds.`);
      let url: string;
      try {
        url = await checkWebhookUrl(params.delivery.url);
      } catch (err) {
        if (err instanceof WebhookUrlError) throw new ProtocolError(ProtocolErrorCode.InvalidParams, err.message);
        throw err;
      }
      // We never promise "no expiry": ttlMs null or too long becomes 7 days.
      const ttl = Math.min(params.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS);
      const store = companyEvents(env, tenant);
      const saved = await store.subscribe({ userId: tenant.userId, name: name.data, url, secret: params.delivery.secret, expiresAt: Date.now() + ttl });
      if (!saved.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, saved.error);
      if (!saved.sub.verified) {
        // No event is ever sent to a URL that has not echoed our challenge.
        if (!(await verifyEndpoint(url, params.delivery.secret, saved.sub.id))) {
          if (saved.created) await store.remove(saved.sub.id);
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'The webhook URL did not pass verification: it must answer our POST {"type":"verification","challenge":"..."} with a 2xx response whose body is the challenge (as text, or as {"challenge":"..."}).',
          );
        }
        await store.markVerified(saved.sub.id);
      }
      const cursor = await forTenant(env, tenant, (db) => headCursor(db, tenant.orgId));
      return {
        resultType: "complete",
        id: saved.sub.id,
        refreshBefore: new Date(saved.sub.expiresAt).toISOString(),
        // Delivery starts at the head: this server does not replay history to
        // webhooks (use events/poll with maxAgeMs, or list_recent_events).
        cursor,
        truncated: false,
      };
    },
  );

  low.setRequestHandler(
    "events/unsubscribe",
    {
      params: z.object({
        name: z.string().max(100),
        arguments: Args,
        delivery: z.object({ url: z.string().max(2000) }).passthrough(),
      }),
    },
    async (params) => {
      const name = Name.safeParse(params.name);
      if (!name.success) throw unknownEvent();
      let url = params.delivery.url;
      try {
        url = new URL(url).toString(); // the same normal form subscribe stored
      } catch {
        // not a URL: nothing can match it
      }
      // Only the caller's OWN subscription (same user, name and URL) is removed.
      await companyEvents(env, tenant).unsubscribe(tenant.userId, name.data as EventName, url);
      return {};
    },
  );

  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
}

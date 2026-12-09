/**
 * Sealed confirmations for destructive or irreversible tools (step 16).
 *
 * Why this exists: the server is stateless, so when a tool asks the user to
 * confirm, the context of that confirmation travels to the client and comes
 * back on the retry: `requestState` for an elicitation, or a confirmation
 * token for the two-call fallback. Anything the client sends back can be
 * changed, so it is sealed with an HMAC key only the server knows.
 *
 * The sealing, expiry and constant-time check come from MCP SDK v2's
 * createRequestStateCodec. The codec only binds what WE give it, so this file
 * decides exactly what goes in:
 *   - bind():   the company (orgId) and user (userId) from the VERIFIED token.
 *               State minted for one person in one company is refused for
 *               anyone else (the codec answers "bind").
 *   - payload:  the purpose (elicitation or two-call), the tool name, a
 *               SHA-256 hash of the tool's business arguments, and the word
 *               the user must type. The codec signs it, so the client can read
 *               it but not change it. checkPayload() compares it with the
 *               CURRENT call.
 *   - expiry:   5 minutes (TTL_SECONDS).
 *
 * Known limit: the state is not single-use. The SAME user can replay it for
 * the SAME call until it expires. The actions it guards are idempotent
 * (removing an already-removed member, clearing an empty draft), so a replay
 * changes nothing more. See SECURITY.md (R5).
 */
import { createRequestStateCodec, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";

export const TTL_SECONDS = 300;

/** Who is confirming, from the tenant context (never from tool input). */
export interface Principal {
  orgId: string;
  userId: string;
}

// Step 20 adds "url-elicitation": the user opens a page outside the chat (Stripe Checkout).
export type ConfirmationPurpose = "elicitation" | "two-call" | "url-elicitation";

/** What the codec signs. Readable by the client, so no secrets in here. */
export interface ConfirmationPayload {
  v: 1;
  purpose: ConfirmationPurpose;
  tool: string;
  /** base64url SHA-256 of the canonical JSON of the business arguments. */
  args: string;
  /** What the user must type to confirm (an email, an order number, a word). */
  word: string;
}

/** The current call, to compare a payload against. */
export interface ConfirmationCall {
  tool: string;
  /** The business arguments only, WITHOUT confirmationToken / confirmWord. */
  args: unknown;
}

export type ConfirmationRefusal =
  | "missing"
  | "malformed"
  | "bad_signature"
  | "expired"
  | "wrong_person"
  | "wrong_purpose"
  | "wrong_tool"
  | "args_changed"
  | "word_mismatch"
  | "declined"
  | "not_configured";

export type ConfirmationResult = { ok: true } | { ok: false; reason: ConfirmationRefusal; message: string };

// Messages are safe to show to the model: they never echo the state or the key.
const MESSAGES: Record<ConfirmationRefusal, string> = {
  missing: "This action needs confirmation. Nothing was changed.",
  malformed: "The confirmation is not valid. Nothing was changed. Start again without a confirmation token.",
  bad_signature: "The confirmation is not valid. Nothing was changed. Start again without a confirmation token.",
  expired: "The confirmation has expired. Nothing was changed. Start again without a confirmation token.",
  wrong_person: "This confirmation was given by a different person or company and was refused. Nothing was changed.",
  wrong_purpose: "The confirmation is not valid for this kind of request. Nothing was changed.",
  wrong_tool: "This confirmation was given for a different action and was refused. Nothing was changed.",
  args_changed: "The action changed after the user confirmed it. Nothing was changed. Ask the user to confirm the new action.",
  word_mismatch: "The confirmation word does not match, so nothing was changed. Ask the user to type it exactly.",
  declined: "The user did not confirm, so nothing was changed.",
  not_configured: "Confirmations are not set up on this server (CONFIRM_HMAC_KEY is missing), so nothing was changed. Tell the user to contact the Stockroom team.",
};

export function refuse(reason: ConfirmationRefusal): { ok: false; reason: ConfirmationRefusal; message: string } {
  return { ok: false, reason, message: MESSAGES[reason] };
}

/**
 * The codec for one request. Returns null when no key is configured, so the
 * destructive tools fail closed (they refuse) instead of running unconfirmed.
 * The SDK throws a RangeError for a key shorter than 32 bytes: also a
 * configuration error, and also fail closed.
 */
export function createConfirmationCodec(key: string | undefined, principal: Principal): RequestStateCodec<ConfirmationPayload> | null {
  if (!key) return null;
  try {
    return createRequestStateCodec<ConfirmationPayload>({
      key,
      ttlSeconds: TTL_SECONDS,
      // Bound to the company AND the user from the verified token. The NUL
      // separator stops "a" + "bc" from matching "ab" + "c". The codec stores
      // only an HMAC of this string, never the ids themselves.
      bind: () => `org:${principal.orgId}\u0000user:${principal.userId}`,
    });
  } catch (err) {
    console.error("confirmation codec not created:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

// ---------- argument hashing ----------

/**
 * JSON with object keys sorted at every level, so {a,b} and {b,a} hash the
 * same. Undefined object values are dropped, like JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(record[k])).join(",") + "}";
}

export async function hashArgs(args: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(args)));
  let binary = "";
  for (const b of new Uint8Array(digest)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---------- mint and check ----------

export async function mintConfirmation(
  codec: RequestStateCodec<ConfirmationPayload>,
  ctx: ServerContext,
  purpose: ConfirmationPurpose,
  call: ConfirmationCall,
  word: string,
): Promise<string> {
  const payload: ConfirmationPayload = { v: 1, purpose, tool: call.tool, args: await hashArgs(call.args), word };
  return codec.mint(payload, ctx);
}

function isPayload(value: unknown): value is ConfirmationPayload {
  if (value === null || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === 1 &&
    (p.purpose === "elicitation" || p.purpose === "two-call" || p.purpose === "url-elicitation") &&
    typeof p.tool === "string" &&
    typeof p.args === "string" &&
    typeof p.word === "string"
  );
}

/**
 * Compares a payload the codec has ALREADY verified (signature, expiry and
 * person) with the current call: same purpose, same tool, same arguments.
 */
export async function checkPayload(payload: unknown, purpose: ConfirmationPurpose, call: ConfirmationCall): Promise<ConfirmationResult> {
  if (!isPayload(payload)) return refuse("malformed");
  if (payload.purpose !== purpose) return refuse("wrong_purpose");
  if (payload.tool !== call.tool) return refuse("wrong_tool");
  if (payload.args !== (await hashArgs(call.args))) return refuse("args_changed");
  return { ok: true };
}

/** The codec throws a fixed reason code; map it to ours. */
function refusalFromCodec(err: unknown): ConfirmationRefusal {
  const code = err instanceof Error ? err.message : "";
  if (code === "expired") return "expired";
  if (code === "bind") return "wrong_person";
  if (code === "mac") return "bad_signature";
  return "malformed";
}

/**
 * Opens a two-call confirmation token: verifies it with the codec (signature,
 * expiry, company and user), then checks it was made for THIS call.
 * Returns the payload so the caller can check the typed word.
 */
export async function openTwoCallToken(
  codec: RequestStateCodec<ConfirmationPayload>,
  ctx: ServerContext,
  token: string | undefined,
  call: ConfirmationCall,
): Promise<{ ok: true; payload: ConfirmationPayload } | { ok: false; reason: ConfirmationRefusal; message: string }> {
  if (!token) return refuse("missing");
  let payload: ConfirmationPayload;
  try {
    payload = await codec.verify(token, ctx);
  } catch (err) {
    return refuse(refusalFromCodec(err));
  }
  const checked = await checkPayload(payload, "two-call", call);
  if (!checked.ok) return checked;
  return { ok: true, payload };
}

// ---------- typed confirmation ----------

/**
 * The user types the email, order number or word the tool names.
 * Trims spaces and ignores case; everything else must match exactly.
 */
export function typedConfirmationMatches(expected: string, typed: unknown): boolean {
  if (typeof typed !== "string") return false;
  const want = expected.trim().toLowerCase();
  return want !== "" && typed.trim().toLowerCase() === want;
}

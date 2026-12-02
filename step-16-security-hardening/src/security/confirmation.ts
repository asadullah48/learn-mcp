/**
 * Sealed confirmations for destructive or irreversible tools (step 16).
 *
 * Why this exists: the server is stateless, so when a tool asks the user to
 * confirm, the context of that confirmation travels to the client and comes
 * back on the retry (`requestState` for elicitation, or a confirmation token
 * for the two-call fallback). Anything the client sends back can be changed,
 * so we sign it with an HMAC key that only the server knows, and bind it to:
 *   - the company (orgId) and user (userId) from the VERIFIED token, never tool input
 *   - the tool name
 *   - a SHA-256 hash of the tool's business arguments
 *   - a short expiry
 * A retry is refused if any of these differ, so a confirmation cannot be
 * replayed by another user, another company, for another tool, or for
 * different arguments.
 *
 * Known limit: a stateless token can be reused until it expires by the SAME
 * user for the SAME call. Keep the expiry short; single use would need a
 * store such as a Durable Object (see SECURITY.md).
 *
 * Uses only Web Crypto, so it runs in Workers and in Node 20+ with no
 * dependencies.
 */

/** Who is confirming what. orgId and userId must come from the tenant context. */
export interface ConfirmationBinding {
  orgId: string;
  userId: string;
  tool: string;
  /** The tool's business arguments, WITHOUT the confirmation fields themselves. */
  args: unknown;
}

/** Elicitation requestState and two-call tokens are not interchangeable. */
export type ConfirmationPurpose = "elicitation" | "two-call";

export type ConfirmationRefusal =
  | "missing"
  | "malformed"
  | "bad_signature"
  | "wrong_purpose"
  | "expired"
  | "wrong_company"
  | "wrong_user"
  | "wrong_tool"
  | "args_changed"
  | "word_mismatch";

export type ConfirmationResult =
  | { ok: true }
  | { ok: false; reason: ConfirmationRefusal; message: string };

interface SealedPayload {
  v: 1;
  p: ConfirmationPurpose;
  o: string; // orgId
  u: string; // userId
  t: string; // tool
  a: string; // base64url SHA-256 of canonical args
  exp: number; // unix seconds
  n: string; // random nonce, so two seals are never identical
}

export const DEFAULT_TTL_SECONDS = 300;
export const MAX_TTL_SECONDS = 600;
/** 32 bytes is the minimum we accept for an HMAC-SHA256 key. */
export const MIN_KEY_BYTES = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Messages are safe to show to the model: they never echo the token or the key.
const MESSAGES: Record<ConfirmationRefusal, string> = {
  missing: "This action needs confirmation. Ask the user to confirm, then retry with the confirmation.",
  malformed: "The confirmation is not valid. Ask the user to confirm again.",
  bad_signature: "The confirmation is not valid. Ask the user to confirm again.",
  wrong_purpose: "The confirmation is not valid for this kind of request. Ask the user to confirm again.",
  expired: "The confirmation has expired. Ask the user to confirm again.",
  wrong_company: "This confirmation belongs to a different company and was refused.",
  wrong_user: "This confirmation belongs to a different user and was refused.",
  wrong_tool: "This confirmation was given for a different action and was refused.",
  args_changed: "The action changed after the user confirmed it. Ask the user to confirm the new action.",
  word_mismatch: "The confirmation word does not match. Ask the user to type it exactly.",
};

function refuse(reason: ConfirmationRefusal): ConfirmationResult {
  return { ok: false, reason, message: MESSAGES[reason] };
}

// ---------- encoding helpers ----------

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * JSON with object keys sorted at every level, so {a,b} and {b,a} hash the
 * same. Undefined object values are dropped, like JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    // JSON.stringify(undefined) is undefined; treat it as null so the hash is defined.
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(record[k])).join(",") + "}";
}

async function hashArgs(args: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonicalJson(args)));
  return toBase64Url(new Uint8Array(digest));
}

async function importKey(secret: string): Promise<CryptoKey> {
  const raw = encoder.encode(secret);
  if (raw.byteLength < MIN_KEY_BYTES) {
    // A configuration error, not a user error: fail loudly so it is fixed before deploy.
    throw new Error(`CONFIRM_HMAC_KEY must be at least ${MIN_KEY_BYTES} bytes`);
  }
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function nowSeconds(now?: number): number {
  return Math.floor((now ?? Date.now()) / 1000);
}

// ---------- seal and open ----------

export interface SealOptions {
  purpose: ConfirmationPurpose;
  ttlSeconds?: number;
  /** Milliseconds since epoch; tests pass this to control time. */
  now?: number;
}

/** Create the sealed state to send to the client. Format: base64url(payload).base64url(hmac). */
export async function sealConfirmation(
  secret: string,
  binding: ConfirmationBinding,
  options: SealOptions,
): Promise<string> {
  const ttl = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be an integer from 1 to ${MAX_TTL_SECONDS}`);
  }
  const nonce = new Uint8Array(16);
  crypto.getRandomValues(nonce);
  const payload: SealedPayload = {
    v: 1,
    p: options.purpose,
    o: binding.orgId,
    u: binding.userId,
    t: binding.tool,
    a: await hashArgs(binding.args),
    exp: nowSeconds(options.now) + ttl,
    n: toBase64Url(nonce),
  };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await importKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `${body}.${toBase64Url(new Uint8Array(signature))}`;
}

export interface OpenOptions {
  purpose: ConfirmationPurpose;
  now?: number;
}

function isPayload(value: unknown): value is SealedPayload {
  if (value === null || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === 1 &&
    (p.p === "elicitation" || p.p === "two-call") &&
    typeof p.o === "string" &&
    typeof p.u === "string" &&
    typeof p.t === "string" &&
    typeof p.a === "string" &&
    typeof p.exp === "number" &&
    typeof p.n === "string"
  );
}

/**
 * Check sealed state sent back by the client against the CURRENT call.
 * The signature is checked first, so nothing inside an unsigned payload is trusted.
 */
export async function openConfirmation(
  secret: string,
  sealed: string | undefined | null,
  binding: ConfirmationBinding,
  options: OpenOptions,
): Promise<ConfirmationResult> {
  if (sealed === undefined || sealed === null || sealed === "") return refuse("missing");
  if (sealed.length > 4096) return refuse("malformed");

  const parts = sealed.split(".");
  if (parts.length !== 2) return refuse("malformed");
  const [body, sig] = parts as [string, string];
  const sigBytes = fromBase64Url(sig);
  const bodyBytes = fromBase64Url(body);
  if (!sigBytes || !bodyBytes) return refuse("malformed");

  const key = await importKey(secret);
  // crypto.subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(body));
  if (!valid) return refuse("bad_signature");

  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(bodyBytes));
  } catch {
    return refuse("malformed");
  }
  if (!isPayload(payload)) return refuse("malformed");

  if (payload.p !== options.purpose) return refuse("wrong_purpose");
  if (nowSeconds(options.now) > payload.exp) return refuse("expired");
  if (payload.o !== binding.orgId) return refuse("wrong_company");
  if (payload.u !== binding.userId) return refuse("wrong_user");
  if (payload.t !== binding.tool) return refuse("wrong_tool");
  if (payload.a !== (await hashArgs(binding.args))) return refuse("args_changed");
  return { ok: true };
}

// ---------- typed confirmation ----------

/**
 * The user types the order number (or the word the tool names) to confirm.
 * Trims spaces and ignores case; everything else must match exactly.
 */
export function typedConfirmationMatches(expected: string, typed: unknown): boolean {
  if (typeof typed !== "string") return false;
  return typed.trim().toLowerCase() === expected.trim().toLowerCase() && expected.trim() !== "";
}

// ---------- two-call fallback ----------

/** What the first call returns to a client without elicitation. */
export interface TwoCallChallenge {
  status: "confirmation_required";
  /** Plain words: exactly what will happen. Shown to the user by the model. */
  summary: string;
  /** What the user must type (order number or the named word). */
  confirmWord: string;
  /** Send this back unchanged as `confirmationToken` on the second call. */
  confirmationToken: string;
  expiresInSeconds: number;
}

export async function createTwoCallChallenge(
  secret: string,
  binding: ConfirmationBinding,
  summary: string,
  confirmWord: string,
  options: { ttlSeconds?: number; now?: number } = {},
): Promise<TwoCallChallenge> {
  const ttl = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const confirmationToken = await sealConfirmation(secret, binding, {
    purpose: "two-call",
    ttlSeconds: ttl,
    now: options.now,
  });
  return { status: "confirmation_required", summary, confirmWord, confirmationToken, expiresInSeconds: ttl };
}

/** Second call: the token must be valid for THIS call, and the typed word must match. */
export async function verifyTwoCallConfirmation(
  secret: string,
  binding: ConfirmationBinding,
  confirmationToken: string | undefined,
  expectedWord: string,
  typedWord: unknown,
  options: { now?: number } = {},
): Promise<ConfirmationResult> {
  const result = await openConfirmation(secret, confirmationToken, binding, { purpose: "two-call", now: options.now });
  if (!result.ok) return result;
  if (!typedConfirmationMatches(expectedWord, typedWord)) {
    return refuse("word_mismatch");
  }
  return { ok: true };
}

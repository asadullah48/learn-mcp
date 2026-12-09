// Step 16: unit tests for the sealed confirmation (src/security/confirmation.ts).
// The sealing is MCP SDK v2's createRequestStateCodec; these tests prove that
// what WE bind and put in the payload refuses every replay SECURITY.md lists.
// No database needed.
import type { ServerContext } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalJson,
  checkPayload,
  createConfirmationCodec,
  mintConfirmation,
  openTwoCallToken,
  TTL_SECONDS,
  typedConfirmationMatches,
  type ConfirmationCall,
} from "../src/security/confirmation";

// Test-only keys. The real one is a Wrangler secret (CONFIRM_HMAC_KEY).
const KEY = "test-only-key-0123456789abcdef-0123456789";
const OTHER_KEY = "another-test-key-0123456789abcdef-012345";

// bind() reads the principal from the closure, so the ctx is not used.
const ctx = {} as ServerContext;

const ali = { orgId: "org_acme", userId: "user_ali" };
const sara = { orgId: "org_acme", userId: "user_sara" }; // same company, other user
const bob = { orgId: "org_globex", userId: "user_bob" }; // other company
const aliInGlobex = { orgId: "org_globex", userId: "user_ali" }; // same user id, other company

const removeCarl: ConfirmationCall = { tool: "remove_member", args: { email: "carl@acme.test" } };

function codecFor(principal: { orgId: string; userId: string }, key = KEY) {
  const codec = createConfirmationCodec(key, principal);
  if (!codec) throw new Error("codec not created");
  return codec;
}

afterEach(() => vi.restoreAllMocks());

describe("sealed confirmation (createRequestStateCodec)", () => {
  it("accepts the same company, user, tool and arguments before expiry", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    const opened = await openTwoCallToken(codecFor(ali), ctx, token, removeCarl);
    expect(opened.ok).toBe(true);
  });

  it("does not care about argument key order", async () => {
    const call = { tool: "t", args: { a: 1, b: 2 } };
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", call, "x");
    const opened = await openTwoCallToken(codecFor(ali), ctx, token, { tool: "t", args: { b: 2, a: 1 } });
    expect(opened.ok).toBe(true);
  });

  it("refuses changed arguments", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    const opened = await openTwoCallToken(codecFor(ali), ctx, token, { tool: "remove_member", args: { email: "dana@acme.test" } });
    expect(opened).toMatchObject({ ok: false, reason: "args_changed" });
  });

  it("refuses a different tool", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    const opened = await openTwoCallToken(codecFor(ali), ctx, token, { tool: "clear_draft", args: { email: "carl@acme.test" } });
    expect(opened).toMatchObject({ ok: false, reason: "wrong_tool" });
  });

  it("refuses another user in the same company", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    expect(await openTwoCallToken(codecFor(sara), ctx, token, removeCarl)).toMatchObject({ ok: false, reason: "wrong_person" });
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    expect(await openTwoCallToken(codecFor(bob), ctx, token, removeCarl)).toMatchObject({ ok: false, reason: "wrong_person" });
  });

  it("refuses the same user id acting in another company", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    expect(await openTwoCallToken(codecFor(aliInGlobex), ctx, token, removeCarl)).toMatchObject({ ok: false, reason: "wrong_person" });
  });

  it("refuses an expired confirmation", async () => {
    const start = Date.now();
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    vi.spyOn(Date, "now").mockReturnValue(start + (TTL_SECONDS + 2) * 1000);
    expect(await openTwoCallToken(codecFor(ali), ctx, token, removeCarl)).toMatchObject({ ok: false, reason: "expired" });
  });

  it("refuses a missing token", async () => {
    expect(await openTwoCallToken(codecFor(ali), ctx, undefined, removeCarl)).toMatchObject({ ok: false, reason: "missing" });
    expect(await openTwoCallToken(codecFor(ali), ctx, "", removeCarl)).toMatchObject({ ok: false, reason: "missing" });
  });

  it("refuses malformed tokens", async () => {
    for (const bad of ["no-dot", "v1.", "x1.abc.def", "v1.abc.!!!"]) {
      expect(await openTwoCallToken(codecFor(ali), ctx, bad, removeCarl)).toMatchObject({ ok: false });
    }
  });

  it("refuses a body edited by the client (for example a later expiry)", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    const dot = token.lastIndexOf(".");
    const body = JSON.parse(atob(token.slice(3, dot).replace(/-/g, "+").replace(/_/g, "/")));
    body.exp += 3600;
    body.p.args = "anything";
    const forged = btoa(JSON.stringify(body)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const opened = await openTwoCallToken(codecFor(ali), ctx, `v1.${forged}${token.slice(dot)}`, removeCarl);
    expect(opened).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses an edited signature", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    const last = token.at(-1) === "A" ? "B" : "A";
    expect(await openTwoCallToken(codecFor(ali), ctx, token.slice(0, -1) + last, removeCarl)).toMatchObject({ ok: false });
  });

  it("refuses a token sealed with another key (for example after rotation)", async () => {
    const token = await mintConfirmation(codecFor(ali, OTHER_KEY), ctx, "two-call", removeCarl, "carl@acme.test");
    expect(await openTwoCallToken(codecFor(ali), ctx, token, removeCarl)).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("does not accept elicitation state as a two-call token", async () => {
    const state = await mintConfirmation(codecFor(ali), ctx, "elicitation", removeCarl, "carl@acme.test");
    expect(await openTwoCallToken(codecFor(ali), ctx, state, removeCarl)).toMatchObject({ ok: false, reason: "wrong_purpose" });
  });

  it("checkPayload refuses a two-call payload used as elicitation state", async () => {
    const codec = codecFor(ali);
    const token = await mintConfirmation(codec, ctx, "two-call", removeCarl, "carl@acme.test");
    const payload = await codec.verify(token, ctx);
    expect(await checkPayload(payload, "elicitation", removeCarl)).toMatchObject({ ok: false, reason: "wrong_purpose" });
    expect(await checkPayload({ nonsense: true }, "elicitation", removeCarl)).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("fails closed without a key or with a key shorter than 32 bytes", () => {
    expect(createConfirmationCodec(undefined, ali)).toBeNull();
    expect(createConfirmationCodec("", ali)).toBeNull();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(createConfirmationCodec("short", ali)).toBeNull();
  });

  it("refusal messages never include the token", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    const opened = await openTwoCallToken(codecFor(bob), ctx, token, removeCarl);
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.message).not.toContain(token);
  });

  it("the token carries no raw company or user id (only an HMAC tag)", async () => {
    const token = await mintConfirmation(codecFor(ali), ctx, "two-call", removeCarl, "carl@acme.test");
    const body = atob(token.slice(3, token.lastIndexOf(".")).replace(/-/g, "+").replace(/_/g, "/"));
    expect(body).not.toContain("org_acme");
    expect(body).not.toContain("user_ali");
  });
});

describe("typed confirmation word", () => {
  it("matches ignoring case and outer spaces", () => {
    expect(typedConfirmationMatches("carl@acme.test", "  CARL@acme.test ")).toBe(true);
  });

  it("refuses a wrong word, a non-string and an empty expected word", () => {
    expect(typedConfirmationMatches("CLEAR", "yes")).toBe(false);
    expect(typedConfirmationMatches("CLEAR", 1)).toBe(false);
    expect(typedConfirmationMatches("", "")).toBe(false);
  });
});

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined values", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

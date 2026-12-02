// Tests for the sealed confirmation (step 16). Each refusal in SECURITY.md has a test here.
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  createTwoCallChallenge,
  openConfirmation,
  sealConfirmation,
  typedConfirmationMatches,
  verifyTwoCallConfirmation,
  type ConfirmationBinding,
} from "../src/security/confirmation";

// Test-only key. The real one is a Wrangler secret (CONFIRM_HMAC_KEY).
const KEY = "test-only-key-0123456789abcdef-0123456789";
const OTHER_KEY = "another-test-key-0123456789abcdef-012345";
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const cancelOrder: ConfirmationBinding = {
  orgId: "org_acme",
  userId: "user_ali",
  tool: "cancel_order",
  args: { orderNumber: "SO-1042", reason: "customer request" },
};

async function seal(binding = cancelOrder, now = NOW) {
  return sealConfirmation(KEY, binding, { purpose: "elicitation", now });
}

describe("sealed requestState", () => {
  it("accepts the same company, user, tool and arguments before expiry", async () => {
    const state = await seal();
    expect(await openConfirmation(KEY, state, cancelOrder, { purpose: "elicitation", now: NOW + 60_000 })).toEqual({ ok: true });
  });

  it("does not care about argument key order", async () => {
    const state = await seal();
    const reordered = { ...cancelOrder, args: { reason: "customer request", orderNumber: "SO-1042" } };
    const result = await openConfirmation(KEY, state, reordered, { purpose: "elicitation", now: NOW });
    expect(result.ok).toBe(true);
  });

  it("refuses changed arguments", async () => {
    const state = await seal();
    const changed = { ...cancelOrder, args: { orderNumber: "SO-9999", reason: "customer request" } };
    const result = await openConfirmation(KEY, state, changed, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "args_changed" });
  });

  it("refuses a different tool", async () => {
    const state = await seal();
    const result = await openConfirmation(KEY, state, { ...cancelOrder, tool: "delete_note" }, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "wrong_tool" });
  });

  it("refuses another user in the same company", async () => {
    const state = await seal();
    const result = await openConfirmation(KEY, state, { ...cancelOrder, userId: "user_sara" }, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "wrong_user" });
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const state = await seal();
    const otherCompany = { ...cancelOrder, orgId: "org_globex", userId: "user_bob" };
    const result = await openConfirmation(KEY, state, otherCompany, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "wrong_company" });
  });

  it("refuses an expired confirmation", async () => {
    const state = await sealConfirmation(KEY, cancelOrder, { purpose: "elicitation", ttlSeconds: 60, now: NOW });
    const result = await openConfirmation(KEY, state, cancelOrder, { purpose: "elicitation", now: NOW + 61_000 });
    expect(result).toMatchObject({ ok: false, reason: "expired" });
  });

  it("refuses a missing confirmation", async () => {
    for (const missing of [undefined, null, ""]) {
      const result = await openConfirmation(KEY, missing, cancelOrder, { purpose: "elicitation", now: NOW });
      expect(result).toMatchObject({ ok: false, reason: "missing" });
    }
  });

  it("refuses malformed state", async () => {
    for (const bad of ["no-dot", "a.b.c", "abc.!!!", "x".repeat(5000)]) {
      const result = await openConfirmation(KEY, bad, cancelOrder, { purpose: "elicitation", now: NOW });
      expect(result).toMatchObject({ ok: false, reason: "malformed" });
    }
  });

  it("refuses a payload edited by the client (for example a later expiry or another company)", async () => {
    const state = await seal();
    const [body, sig] = state.split(".") as [string, string];
    const json = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    json.exp += 3600;
    json.o = "org_globex";
    const forgedBody = btoa(JSON.stringify(json)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const result = await openConfirmation(KEY, `${forgedBody}.${sig}`, cancelOrder, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses an edited signature", async () => {
    const state = await seal();
    const [body, sig] = state.split(".") as [string, string];
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    const result = await openConfirmation(KEY, `${body}.${flipped}`, cancelOrder, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses state sealed with a different key (for example after key rotation)", async () => {
    const state = await sealConfirmation(OTHER_KEY, cancelOrder, { purpose: "elicitation", now: NOW });
    const result = await openConfirmation(KEY, state, cancelOrder, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("does not accept a two-call token as elicitation state", async () => {
    const token = await sealConfirmation(KEY, cancelOrder, { purpose: "two-call", now: NOW });
    const result = await openConfirmation(KEY, token, cancelOrder, { purpose: "elicitation", now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "wrong_purpose" });
  });

  it("never produces the same state twice", async () => {
    expect(await seal()).not.toEqual(await seal());
  });

  it("refuses a short key and an over-long expiry at seal time", async () => {
    await expect(sealConfirmation("short", cancelOrder, { purpose: "elicitation" })).rejects.toThrow(/at least 32 bytes/);
    await expect(sealConfirmation(KEY, cancelOrder, { purpose: "elicitation", ttlSeconds: 3600 })).rejects.toThrow(/ttlSeconds/);
  });

  it("refusal messages never include the state or the key", async () => {
    const state = await seal();
    const result = await openConfirmation(KEY, state, { ...cancelOrder, orgId: "org_globex" }, { purpose: "elicitation", now: NOW });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain(state);
      expect(result.message).not.toContain(KEY);
    }
  });
});

describe("typed confirmation word", () => {
  it("matches ignoring case and outer spaces", () => {
    expect(typedConfirmationMatches("SO-1042", "  so-1042 ")).toBe(true);
  });

  it("refuses a wrong word, a non-string and an empty expected word", () => {
    expect(typedConfirmationMatches("SO-1042", "SO-1043")).toBe(false);
    expect(typedConfirmationMatches("SO-1042", 1042)).toBe(false);
    expect(typedConfirmationMatches("", "")).toBe(false);
  });
});

describe("two-call fallback", () => {
  it("first call returns a summary and token; second call with token and word succeeds", async () => {
    const challenge = await createTwoCallChallenge(KEY, cancelOrder, "Cancel order SO-1042 for Acme.", "SO-1042", { now: NOW });
    expect(challenge.status).toBe("confirmation_required");
    const result = await verifyTwoCallConfirmation(KEY, cancelOrder, challenge.confirmationToken, "SO-1042", "SO-1042", { now: NOW });
    expect(result).toEqual({ ok: true });
  });

  it("second call without the token is refused", async () => {
    const result = await verifyTwoCallConfirmation(KEY, cancelOrder, undefined, "SO-1042", "SO-1042", { now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "missing" });
  });

  it("second call with the wrong word is refused", async () => {
    const challenge = await createTwoCallChallenge(KEY, cancelOrder, "Cancel order SO-1042.", "SO-1042", { now: NOW });
    const result = await verifyTwoCallConfirmation(KEY, cancelOrder, challenge.confirmationToken, "SO-1042", "yes", { now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "word_mismatch" });
  });

  it("a token from one company is refused for another company", async () => {
    const challenge = await createTwoCallChallenge(KEY, cancelOrder, "Cancel order SO-1042.", "SO-1042", { now: NOW });
    const otherCompany = { ...cancelOrder, orgId: "org_globex", userId: "user_bob" };
    const result = await verifyTwoCallConfirmation(KEY, otherCompany, challenge.confirmationToken, "SO-1042", "SO-1042", { now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "wrong_company" });
  });

  it("an elicitation state cannot be used as a two-call token", async () => {
    const state = await seal();
    const result = await verifyTwoCallConfirmation(KEY, cancelOrder, state, "SO-1042", "SO-1042", { now: NOW });
    expect(result).toMatchObject({ ok: false, reason: "wrong_purpose" });
  });
});

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined values", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

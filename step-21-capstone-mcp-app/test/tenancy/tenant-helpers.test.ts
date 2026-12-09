import { describe, expect, it } from "vitest";
import { createTenantContext, tenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant";
import { isEnvelope } from "../../src/background";

// Unit tests for the tenant helpers. No database, no sign-in.
const identity = { orgId: "orgA1", userId: "userA1", role: "member" as const };

describe("tenant helpers", () => {
  it("tenantKey always starts with the verified company", () => {
    expect(tenantKey({ orgId: "orgA1" }, "settings")).toBe("org:orgA1:settings");
    expect(tenantKey({ orgId: "orgA1" }, "settings")).not.toBe(tenantKey({ orgId: "orgB2" }, "settings"));
  });

  it("tenantKey refuses parts that could fake another company's key", () => {
    expect(() => tenantKey({ orgId: "orgA1" }, "settings:org:orgB2")).toThrow();
    expect(() => tenantKey({ orgId: "orgA1" }, "")).toThrow();
    expect(() => tenantKey({ orgId: "orgA1" })).toThrow();
    expect(() => tenantKey({ orgId: "org:B" }, "settings")).toThrow();
  });

  it("tenantObjectName names per-user and company-wide objects from the context only", () => {
    expect(tenantObjectName(identity)).toBe("org:orgA1:user:userA1");
    expect(tenantObjectName(identity, "company")).toBe("org:orgA1");
  });

  it("tenantEnvelope carries exactly company, user and request id, and background work checks its shape", () => {
    const ctx = createTenantContext(identity, "req-1");
    expect(tenantEnvelope(ctx)).toEqual({ orgId: "orgA1", userId: "userA1", requestId: "req-1" });
    expect(isEnvelope(tenantEnvelope(ctx))).toBe(true);
    expect(isEnvelope({ orgId: "org:1;drop", userId: "u", requestId: "r" })).toBe(false);
    expect(isEnvelope({ orgId: "o", userId: "u" })).toBe(false);
  });

  it("the context can't be changed after it is made", () => {
    const ctx = createTenantContext(identity, "req-3");
    expect(() => {
      (ctx as { orgId: string }).orgId = "orgB2";
    }).toThrow();
    expect(ctx.orgId).toBe("orgA1");
  });
});

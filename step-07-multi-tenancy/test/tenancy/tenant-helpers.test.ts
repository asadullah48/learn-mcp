import { describe, expect, it } from "vitest";
import { createTenantContext, tenantEnvelope, tenantKey, tenantObjectName, type TenantRoute } from "../../src/tenant";

// Unit tests for the tenant helpers. No database, no sign-in.
const identity = { orgId: "orgA1", userId: "userA1", role: "member" as const };

describe("step 07 tenant helpers", () => {
  it("tenantKey always starts with the verified company", () => {
    expect(tenantKey({ orgId: "orgA1" }, "settings")).toBe("org:orgA1:settings");
    expect(tenantKey({ orgId: "orgA1" }, "cache", "orders-page-1")).toBe("org:orgA1:cache:orders-page-1");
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

  it("tenantEnvelope carries exactly company, user and request id", () => {
    const ctx = createTenantContext(identity, "req-1", async () => ({ tier: "shared", binding: "HYPERDRIVE" }));
    expect(tenantEnvelope(ctx)).toEqual({ orgId: "orgA1", userId: "userA1", requestId: "req-1" });
  });

  it("looks the route up once per request, and retries after a failure", async () => {
    let calls = 0;
    let fail = true;
    const ctx = createTenantContext(identity, "req-2", async (): Promise<TenantRoute> => {
      calls++;
      if (fail) throw new Error("database down");
      return { tier: "dedicated", binding: "HYPERDRIVE_ENTERPRISE" };
    });
    await expect(ctx.route()).rejects.toThrow("database down");
    fail = false;
    expect(await ctx.route()).toEqual({ tier: "dedicated", binding: "HYPERDRIVE_ENTERPRISE" });
    await ctx.route();
    expect(calls).toBe(2);
  });

  it("the context can't be changed after it is made", () => {
    const ctx = createTenantContext(identity, "req-3", async () => ({ tier: "shared", binding: "HYPERDRIVE" }));
    expect(() => {
      (ctx as { orgId: string }).orgId = "orgB2";
    }).toThrow();
    expect(ctx.orgId).toBe("orgA1");
  });
});

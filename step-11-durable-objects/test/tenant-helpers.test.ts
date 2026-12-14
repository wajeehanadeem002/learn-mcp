import { describe, expect, it } from "vitest";
import { TenantContext, TenantEnvelope, tenantKey, tenantObjectName, toEnvelope, toRole } from "../src/tenant";

const A: TenantContext = {
  orgId: "OrgA123",
  userId: "UserA456",
  role: "admin",
  tier: "shared",
  database: "HYPERDRIVE",
  requestId: "6f1f3c1e-8a5b-4c2d-9e0f-1a2b3c4d5e6f",
};
const B: TenantContext = { ...A, orgId: "OrgB789", userId: "UserB012" };

describe("tenantKey", () => {
  it("puts the company first", () => {
    expect(tenantKey(A, "settings")).toBe("org:OrgA123:settings");
    expect(tenantKey(A, "cache", "summary", "2025")).toBe("org:OrgA123:cache:summary:2025");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });

  it("refuses a part that could pose as another level of the key", () => {
    // Without this check, "x:org:OrgB789" would build a key that looks like it holds B's name.
    expect(() => tenantKey(A, `x:org:${B.orgId}`)).toThrow(/no ':'/);
    expect(() => tenantKey(A, "")).toThrow();
    expect(() => tenantKey(A, "a".repeat(129))).toThrow();
  });

  it("needs at least one part", () => {
    expect(() => tenantKey(A)).toThrow(/at least one part/);
  });

  it("refuses a company ID that isn't a plain ID", () => {
    expect(() => tenantKey({ orgId: "OrgA:settings" }, "x")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "x")).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names one user's object inside their company", () => {
    expect(tenantObjectName(A)).toBe("org:OrgA123:user:UserA456");
  });

  it("names a company-wide object from the company alone", () => {
    expect(tenantObjectName(A, "company")).toBe("org:OrgA123");
  });

  it("never gives the same name to two companies or two users", () => {
    const names = new Set([
      tenantObjectName(A),
      tenantObjectName(B),
      tenantObjectName({ ...A, userId: B.userId }),
      tenantObjectName(A, "company"),
      tenantObjectName(B, "company"),
    ]);
    expect(names.size).toBe(5);
  });

  it("refuses IDs with separators", () => {
    expect(() => tenantObjectName({ orgId: "OrgA", userId: "x:user:y" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request, and nothing else", () => {
    expect(toEnvelope(A)).toEqual({ orgId: "OrgA123", userId: "UserA456", requestId: A.requestId });
    // Role and tier are re-read when the work runs, so a demotion in between counts.
    expect(toEnvelope(A)).not.toHaveProperty("role");
    expect(toEnvelope(A)).not.toHaveProperty("tier");
  });

  it("checks an envelope read back from a queue or Workflow", () => {
    expect(TenantEnvelope.safeParse(toEnvelope(A)).success).toBe(true);
    expect(TenantEnvelope.safeParse({ orgId: "OrgA123", userId: "UserA456" }).success).toBe(false); // no requestId
    expect(TenantEnvelope.safeParse({ ...toEnvelope(A), requestId: "not-a-uuid" }).success).toBe(false);
    expect(TenantEnvelope.safeParse({ ...toEnvelope(A), orgId: "a:b" }).success).toBe(false);
  });
});

describe("TenantContext and toRole", () => {
  it("accepts only known roles and tiers", () => {
    expect(TenantContext.safeParse(A).success).toBe(true);
    expect(TenantContext.safeParse({ ...A, role: "owner" }).success).toBe(false);
    expect(TenantContext.safeParse({ ...A, tier: "premium" }).success).toBe(false);
  });

  it("keeps the tier and the database in step", () => {
    expect(TenantContext.safeParse({ ...A, tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" }).success).toBe(true);
    // A dedicated company in the shared database, or a shared one in a dedicated database, is refused.
    expect(TenantContext.safeParse({ ...A, tier: "dedicated", database: "HYPERDRIVE" }).success).toBe(false);
    expect(TenantContext.safeParse({ ...A, tier: "shared", database: "HYPERDRIVE_ENTERPRISE" }).success).toBe(false);
    expect(TenantContext.safeParse({ ...A, database: "hyperdrive" }).success).toBe(false);
  });

  it("maps Better Auth roles to admin or member", () => {
    expect(toRole("admin")).toBe("admin");
    expect(toRole("owner")).toBe("admin");
    expect(toRole("member,admin")).toBe("admin");
    expect(toRole("member")).toBe("member");
    expect(toRole("viewer")).toBe("member");
  });
});

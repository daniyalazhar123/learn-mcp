import { describe, expect, it } from "vitest";
import { createClientMetadataFetcher } from "../src/index";
import {
  createTenantEnvelope,
  isCompanyAdmin,
  parseTenantEnvelope,
  resolveTenantHyperdrive,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../src/server";

const SHARED_CTX: TenantContext = {
  orgId: "org_acme_123",
  orgName: "Acme Distributors",
  userId: "user_alice_456",
  email: "alice@acme.example",
  userName: "Alice",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req_abc_789",
};

const ENTERPRISE_CTX: TenantContext = {
  orgId: "org_mega_999",
  orgName: "MegaRetail Enterprise",
  userId: "user_bob_888",
  email: "bob@megaretail.example",
  userName: "Bob",
  role: "admin",
  tier: "enterprise",
  databaseBinding: "HYPERDRIVE_ENTERPRISE",
  requestId: "req_xyz_111",
};

describe("tenant-scoped helpers (tenantKey, tenantObjectName, TenantEnvelope)", () => {
  it("builds tenant-scoped KV keys prefixed with org:<orgId> and isolates companies", () => {
    expect(tenantKey(SHARED_CTX, "settings")).toBe("org:org_acme_123:settings");
    expect(tenantKey(SHARED_CTX, "cache", "summary", "2025-12")).toBe(
      "org:org_acme_123:cache:summary:2025-12",
    );
    expect(tenantKey(ENTERPRISE_CTX, "settings")).toBe("org:org_mega_999:settings");
    expect(tenantKey(SHARED_CTX, "settings")).not.toBe(tenantKey(ENTERPRISE_CTX, "settings"));
  });

  it("rejects empty, colon-injected, wildcard, or traversal key segments", () => {
    expect(() => tenantKey(SHARED_CTX)).toThrow();
    expect(() => tenantKey(SHARED_CTX, "")).toThrow();
    expect(() => tenantKey(SHARED_CTX, "settings:other")).toThrow();
    expect(() => tenantKey(SHARED_CTX, "../org_mega_999")).toThrow();
    expect(() => tenantKey(SHARED_CTX, "settings*")).toThrow();
    expect(() => tenantKey(SHARED_CTX, "bad space")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "org:injected" }, "settings")).toThrow();
  });

  it("builds deterministic Durable Object names for user and company scopes", () => {
    expect(tenantObjectName(SHARED_CTX)).toBe("org:org_acme_123:user:user_alice_456");
    expect(tenantObjectName(SHARED_CTX, "user")).toBe("org:org_acme_123:user:user_alice_456");
    expect(tenantObjectName(SHARED_CTX, "company")).toBe("org:org_acme_123");
    expect(tenantObjectName(ENTERPRISE_CTX)).toBe("org:org_mega_999:user:user_bob_888");
    expect(() => tenantObjectName({ orgId: "org_acme_123", userId: "bad:id" })).toThrow();
  });

  it("creates and strictly validates TenantEnvelope objects", () => {
    const envelope = createTenantEnvelope(SHARED_CTX);
    expect(envelope).toEqual({
      orgId: "org_acme_123",
      userId: "user_alice_456",
      requestId: "req_abc_789",
    });

    expect(parseTenantEnvelope(envelope)).toEqual(envelope);
    expect(() => parseTenantEnvelope({ orgId: "", userId: "u1", requestId: "r1" })).toThrow();
    expect(() =>
      parseTenantEnvelope({ ...envelope, extraField: "not-allowed" }),
    ).toThrow();
  });

  it("routes shared and enterprise tenants to distinct Hyperdrive bindings and refuses mismatches", () => {
    const fakeEnv = {
      AUTH_DB: {} as D1Database,
      SETTINGS_KV: {} as KVNamespace,
      HYPERDRIVE_SHARED: { connectionString: "postgresql://shared/db" } as Hyperdrive,
      HYPERDRIVE_ENTERPRISE: { connectionString: "postgresql://enterprise/db" } as Hyperdrive,
    };

    const shared = resolveTenantHyperdrive(SHARED_CTX, fakeEnv);
    expect(shared.bindingName).toBe("HYPERDRIVE_SHARED");
    expect(shared.connectionString).toBe("postgresql://shared/db");

    const enterprise = resolveTenantHyperdrive(ENTERPRISE_CTX, fakeEnv);
    expect(enterprise.bindingName).toBe("HYPERDRIVE_ENTERPRISE");
    expect(enterprise.connectionString).toBe("postgresql://enterprise/db");

    // Enterprise tenant must never silently fall back to HYPERDRIVE_SHARED.
    expect(() =>
      resolveTenantHyperdrive(
        { orgId: "org_mega_999", tier: "enterprise", databaseBinding: "HYPERDRIVE_SHARED" },
        fakeEnv,
      ),
    ).toThrow();

    expect(() =>
      resolveTenantHyperdrive(
        { orgId: "org_acme_123", tier: "shared", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
        fakeEnv,
      ),
    ).toThrow();
  });

  it("identifies admin/owner roles accurately", () => {
    expect(isCompanyAdmin("admin")).toBe(true);
    expect(isCompanyAdmin("owner")).toBe(true);
    expect(isCompanyAdmin("member, ADMIN")).toBe(true);
    expect(isCompanyAdmin("member")).toBe(false);
    expect(isCompanyAdmin("viewer")).toBe(false);
  });

  it("enforces CIMD redirect refusal (allowing 304) and loopback SSRF blocking", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const fetcher = createClientMetadataFetcher(async () => new Response(null, { status }));
      await expect(fetcher("https://client.example/metadata.json")).rejects.toThrow(`HTTP ${status}`);
    }

    const ok304Fetcher = createClientMetadataFetcher(async () => new Response(null, { status: 304 }));
    const res304 = await ok304Fetcher("https://client.example/metadata.json");
    expect(res304.status).toBe(304);

    const loopbackFetcher = createClientMetadataFetcher(async () => new Response("{}"));
    await expect(loopbackFetcher("http://127.0.0.1/metadata.json")).rejects.toThrow(
      "Rejected client metadata URL",
    );
  });
});

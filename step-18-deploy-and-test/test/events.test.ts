import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  forTenant,
  getUserStateStub,
  insertOutboxEvent,
  listRecentEvents,
  seedDemoDataForTenant,
  setSqlDriverForTesting,
  type ManagedSqlClient,
  type SqlQueryResult,
  type TenantContext,
  type TenantDatabaseBinding,
} from "../src/server";
import { processEventQueueMessage } from "../src/index";
import {
  EVENTS_EXTENSION,
  eventQueueMessageSchema,
  orderCreatedPayloadSchema,
  salesThresholdReachedPayloadSchema,
  validateWebhookUrl,
} from "../src/events";
import type { ReadDeliveredEventsResult } from "../src/user-state";

interface EventStateStub {
  subscribeToEvent(eventName: string, mode: string, subscriptionId: string): Promise<void>;
  unsubscribeFromEvent(eventName: string, subscriptionId: string): Promise<void>;
  readDeliveredEvents(
    eventName: string,
    cursor: string | null,
    maxEvents: number,
    maxAgeMs?: number,
  ): Promise<ReadDeliveredEventsResult>;
}

function eventStub(orgId: string, userId: string): EventStateStub {
  return getUserStateStub({ orgId, userId }) as unknown as EventStateStub;
}

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      TEST_CONNECTOR_GRANTS: string;
    }
  }
}

const idSuffix = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

function tenantContext(orgId: string, userId: string): TenantContext {
  return {
    orgId,
    orgName: `Org ${orgId}`,
    userId,
    email: `${userId}@example.com`,
    userName: userId,
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE_SHARED",
    requestId: `req-${idSuffix()}`,
  };
}

async function seedCompany(
  orgId: string,
  members: Array<{ userId: string; role?: string }>,
): Promise<void> {
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare(
    `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`,
  )
    .bind(orgId, `Company ${orgId}`, `slug-${orgId}`, now)
    .run();
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "created_at")
     VALUES (?, 'shared', 'HYPERDRIVE_SHARED', ?)`,
  )
    .bind(orgId, now)
    .run();
  for (const member of members) {
    await env.AUTH_DB.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt")
       VALUES (?, ?, ?, 1, NULL, ?, ?)`,
    )
      .bind(member.userId, member.userId, `${member.userId}@example.com`, now, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), orgId, member.userId, member.role ?? "admin", now)
      .run();
  }
}

// ============================================================================
// Outbox test driver (transactional staging + forced-RLS behaviour)
// ============================================================================

interface OutboxRecord {
  org_id: string;
  event_id: string;
  event_name: string;
  dedupe_key: string;
  payload: unknown;
  occurred_at: string;
}

const outboxRows: OutboxRecord[] = [];

function createOutboxTestDriver() {
  return async (
    _connectionString: string,
    _bindingName: TenantDatabaseBinding,
  ): Promise<ManagedSqlClient> => {
    let inTx = false;
    let tenantId: string | null = null;
    let working: OutboxRecord[] = [];

    return {
      async query<R extends Record<string, unknown> = Record<string, unknown>>(
        rawText: string,
        values: unknown[] = [],
      ): Promise<SqlQueryResult<R>> {
        const sql = rawText.replace(/\s+/g, " ").trim();
        const upper = sql.toUpperCase();

        if (upper === "BEGIN") {
          inTx = true;
          tenantId = null;
          working = outboxRows.map((row) => ({ ...row }));
          return { rows: [], rowCount: 0 };
        }
        if (upper === "COMMIT") {
          outboxRows.length = 0;
          outboxRows.push(...working);
          inTx = false;
          tenantId = null;
          working = [];
          return { rows: [], rowCount: 0 };
        }
        if (upper === "ROLLBACK") {
          inTx = false;
          tenantId = null;
          working = [];
          return { rows: [], rowCount: 0 };
        }
        if (upper.startsWith("SELECT SET_CONFIG('APP.TENANT_ID'")) {
          if (!inTx) throw new Error("set_config requires a transaction");
          tenantId = String(values[0] ?? "");
          return { rows: [{ set_config: tenantId } as unknown as R], rowCount: 1 };
        }
        if (!tenantId) throw new Error("RLS fail-closed: app.tenant_id is not set");

        if (upper.startsWith("INSERT INTO PUBLIC.EVENT_OUTBOX")) {
          const [orgId, eventId, eventName, dedupeKey, payloadJson] = values as [
            string,
            string,
            string,
            string,
            string,
          ];
          if (orgId !== tenantId) throw new Error("RLS WITH CHECK violation on event_outbox");
          if (
            working.some((row) => row.org_id === orgId && row.dedupe_key === dedupeKey)
          ) {
            return { rows: [], rowCount: 0 };
          }
          const now = new Date().toISOString();
          working.push({
            org_id: orgId,
            event_id: eventId,
            event_name: eventName,
            dedupe_key: dedupeKey,
            payload: JSON.parse(payloadJson) as unknown,
            occurred_at: now,
          });
          return {
            rows: [{ event_id: eventId, occurred_at: now } as unknown as R],
            rowCount: 1,
          };
        }

        if (upper.startsWith("SELECT EVENT_ID, EVENT_NAME, PAYLOAD, OCCURRED_AT FROM PUBLIC.EVENT_OUTBOX")) {
          const orgId = String(values[0]);
          let rows = working.filter(
            (row) => row.org_id === tenantId && row.org_id === orgId,
          );
          let paramIndex = 1;
          if (upper.includes("EVENT_NAME = $")) {
            const eventName = values[paramIndex++] as string;
            rows = rows.filter((row) => row.event_name === eventName);
          }
          const limit = Number(values[paramIndex] ?? 20);
          rows = rows
            .slice()
            .sort(
              (a, b) =>
                b.occurred_at.localeCompare(a.occurred_at) ||
                b.event_id.localeCompare(a.event_id),
            )
            .slice(0, limit);
          return {
            rows: rows.map((row) => ({
              event_id: row.event_id,
              event_name: row.event_name,
              payload: row.payload,
              occurred_at: row.occurred_at,
            })) as unknown as R[],
            rowCount: rows.length,
          };
        }

        throw new Error(`Outbox test driver does not understand SQL: ${sql.slice(0, 160)}`);
      },
      async end() {},
    };
  };
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

beforeEach(() => {
  outboxRows.length = 0;
});

afterAll(() => {
  setSqlDriverForTesting(null);
});

describe("Step 15: event payloads and webhook URL guard", () => {
  it("defines small strict payloads with no full personal data and validates queue envelopes", () => {
    const orderPayload = {
      orderId: "ORD-2026-ABC12345",
      total: 420.5,
      customerName: "Acme Retail",
      currency: "USD",
      orderDate: "2026-12-21",
    };
    expect(orderCreatedPayloadSchema.safeParse(orderPayload).success).toBe(true);
    expect(
      orderCreatedPayloadSchema.safeParse({ ...orderPayload, customerEmail: "buyer@acme.example" })
        .success,
    ).toBe(false);
    expect(
      orderCreatedPayloadSchema.safeParse({ ...orderPayload, customerCity: "Seattle" }).success,
    ).toBe(false);

    const thresholdPayload = {
      month: "2026-12",
      total: 1500,
      threshold: 1000,
      currency: "USD",
    };
    expect(salesThresholdReachedPayloadSchema.safeParse(thresholdPayload).success).toBe(true);
    expect(
      salesThresholdReachedPayloadSchema.safeParse({ month: "2026-12", total: 1500, threshold: 1000 })
        .success,
    ).toBe(false);

    const envelope = {
      orgId: "org-a",
      userId: "user-a",
      requestId: "req-1",
      eventId: "evt-1",
      occurredAt: "2026-12-21T00:00:00.000Z",
    };
    expect(
      eventQueueMessageSchema.safeParse({
        ...envelope,
        eventName: "order.created",
        payload: orderPayload,
      }).success,
    ).toBe(true);
    expect(
      eventQueueMessageSchema.safeParse({
        ...envelope,
        eventName: "sales.threshold_reached",
        payload: thresholdPayload,
      }).success,
    ).toBe(true);
    expect(
      eventQueueMessageSchema.safeParse({
        ...envelope,
        eventName: "sales.threshold_reached",
        payload: { month: "2026-12", total: 1500, threshold: 1000 },
      }).success,
    ).toBe(false);
    expect(EVENTS_EXTENSION.id).toBe("io.modelcontextprotocol/events");
  });

  it("refuses non-https, credentialed, local and private webhook URLs while allowing public https", () => {
    expect(validateWebhookUrl("https://hooks.example.com/stockroom/events").ok).toBe(true);
    for (const url of [
      "http://hooks.example.com/events",
      "https://user:pass@hooks.example.com/events",
      "https://localhost/events",
      "https://api.localhost/events",
      "https://metadata.google.internal/computeMetadata/v1",
      "https://127.0.0.1/events",
      "https://10.0.0.5/events",
      "https://172.16.0.5/events",
      "https://192.168.1.20/events",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/events",
      "https://[fd00::1]/events",
    ]) {
      expect(validateWebhookUrl(url).ok, `expected ${url} to be rejected`).toBe(false);
    }
  });
});

describe("Step 15: queue fan-out, tenant isolation, duplicate delivery, and threshold state", () => {
  it("delivers only to subscribed users in the event's company and ignores duplicate event IDs", async () => {
    const orgA = `org-a-${idSuffix()}`;
    const orgB = `org-b-${idSuffix()}`;
    const a1 = `user-a1-${idSuffix()}`;
    const a2 = `user-a2-${idSuffix()}`;
    const b1 = `user-b1-${idSuffix()}`;
    await seedCompany(orgA, [{ userId: a1 }, { userId: a2 }]);
    await seedCompany(orgB, [{ userId: b1 }]);

    const stubA1 = eventStub(orgA, a1);
    const stubA2 = eventStub(orgA, a2);
    const stubB1 = eventStub(orgB, b1);
    await stubA1.subscribeToEvent("order.created", "poll", "sub-a1");
    await stubB1.subscribeToEvent("order.created", "poll", "sub-b1");

    const message = {
      orgId: orgA,
      userId: a1,
      requestId: "req-events-1",
      eventId: "evt-order-1",
      eventName: "order.created" as const,
      occurredAt: "2026-12-21T01:00:00.000Z",
      payload: {
        orderId: "ORD-2026-11111111",
        total: 100,
        customerName: "Acme Retail",
        currency: "USD",
        orderDate: "2026-12-21",
      },
    };

    const first = await processEventQueueMessage(env.AUTH_DB, message);
    expect(first.deliveredUserIds).toEqual([a1]);
    expect(first.skippedUserIds).toContain(a2);
    expect(first.deliveredUserIds).not.toContain(b1);

    // Company B's subscribed user never sees Company A's event.
    const bEvents = await stubB1.readDeliveredEvents("order.created", "seq:0", 100);
    expect(bEvents.events).toHaveLength(0);

    // Duplicate delivery of the same event ID is ignored by the DO.
    const second = await processEventQueueMessage(env.AUTH_DB, message);
    expect(second.deliveredUserIds).toEqual([]);
    expect(second.duplicateUserIds).toEqual([a1]);

    const a1Events = await stubA1.readDeliveredEvents("order.created", "seq:0", 100);
    expect(a1Events.events).toHaveLength(1);
    expect(a1Events.events[0]?.eventId).toBe("evt-order-1");
    expect(a1Events.events[0]?.data).toEqual(message.payload);
    expect(await stubA2.readDeliveredEvents("order.created", "seq:0", 100)).toMatchObject({
      events: [],
    });

    // A Company B event goes only to Company B.
    const eventB = {
      ...message,
      orgId: orgB,
      userId: b1,
      requestId: "req-events-b",
      eventId: "evt-order-b-1",
      payload: { ...message.payload, orderId: "ORD-2026-BBBBBBBB" },
    };
    const resultB = await processEventQueueMessage(env.AUTH_DB, eventB);
    expect(resultB.deliveredUserIds).toEqual([b1]);
    expect((await stubA1.readDeliveredEvents("order.created", "seq:0", 100)).events).toHaveLength(1);
    expect((await stubB1.readDeliveredEvents("order.created", "seq:0", 100)).events).toHaveLength(1);

    // Unsubscribing stops future deliveries.
    await stubA1.unsubscribeFromEvent("order.created", "sub-a1");
    const afterUnsubscribe = await processEventQueueMessage(env.AUTH_DB, {
      ...message,
      eventId: "evt-order-2",
      payload: { ...message.payload, orderId: "ORD-2026-22222222" },
    });
    expect(afterUnsubscribe.deliveredUserIds).toEqual([]);
    expect(afterUnsubscribe.skippedUserIds).toContain(a1);
    expect((await stubA1.readDeliveredEvents("order.created", "seq:0", 100)).events).toHaveLength(1);
  });

  it("tracks the last threshold sent per user in UserState and deduplicates threshold events", async () => {
    const orgId = `org-th-${idSuffix()}`;
    const userId = `user-th-${idSuffix()}`;
    await seedCompany(orgId, [{ userId }]);
    const stub = eventStub(orgId, userId);
    await stub.subscribeToEvent("sales.threshold_reached", "poll", "sub-th");

    const base = {
      orgId,
      userId,
      requestId: "req-threshold",
      eventName: "sales.threshold_reached" as const,
      occurredAt: "2026-12-21T02:00:00.000Z",
    };
    const first = await processEventQueueMessage(env.AUTH_DB, {
      ...base,
      eventId: "evt-th-1",
      payload: { month: "2026-12", total: 1200, threshold: 1000, currency: "USD" },
    });
    expect(first.deliveredUserIds).toEqual([userId]);

    // Same month + same threshold with a new event ID is suppressed by the
    // "last threshold sent" state stored in this user's UserState object.
    const second = await processEventQueueMessage(env.AUTH_DB, {
      ...base,
      eventId: "evt-th-2",
      payload: { month: "2026-12", total: 1800, threshold: 1000, currency: "USD" },
    });
    expect(second.deliveredUserIds).toEqual([]);
    expect(second.duplicateUserIds).toEqual([userId]);

    const delivered = await stub.readDeliveredEvents("sales.threshold_reached", "seq:0", 100);
    expect(delivered.events).toHaveLength(1);
    expect(delivered.events[0]?.eventId).toBe("evt-th-1");
  });

  it("re-checks membership at run time and delivers nothing after the originating user is removed", async () => {
    const orgId = `org-removed-${idSuffix()}`;
    const userId = `user-removed-${idSuffix()}`;
    await seedCompany(orgId, [{ userId }]);
    const stub = eventStub(orgId, userId);
    await stub.subscribeToEvent("order.created", "poll", "sub-removed");

    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(orgId, userId)
      .run();

    const result = await processEventQueueMessage(env.AUTH_DB, {
      orgId,
      userId,
      requestId: "req-removed",
      eventId: "evt-removed-1",
      eventName: "order.created",
      occurredAt: "2026-12-21T03:00:00.000Z",
      payload: {
        orderId: "ORD-2026-REMOVED1",
        total: 50,
        customerName: "Acme Retail",
        currency: "USD",
        orderDate: "2026-12-21",
      },
    });
    expect(result.deliveredUserIds).toEqual([]);
    expect((await stub.readDeliveredEvents("order.created", "seq:0", 100)).events).toHaveLength(0);
  });
});

describe("Step 15: transactional outbox and list_recent_events fallback", () => {
  it("writes events transactionally, deduplicates by key, rolls back with the transaction, and isolates tenants", async () => {
    setSqlDriverForTesting(createOutboxTestDriver());
    const orgA = `org-outbox-a-${idSuffix()}`;
    const orgB = `org-outbox-b-${idSuffix()}`;
    const ctxA = tenantContext(orgA, `user-a-${idSuffix()}`);
    const ctxB = tenantContext(orgB, `user-b-${idSuffix()}`);

    const eventA = await forTenant(ctxA, (client) =>
      insertOutboxEvent(client, ctxA, {
        eventName: "order.created",
        dedupeKey: "order:ORD-A-1",
        payload: {
          orderId: "ORD-A-1",
          total: 125,
          customerName: "Alpha Retail",
          currency: "USD",
          orderDate: "2026-12-21",
        },
      }),
    );
    expect(eventA?.eventId).toMatch(/^evt_/);

    // Same dedupe key inside a retry does not insert a second event.
    const duplicate = await forTenant(ctxA, (client) =>
      insertOutboxEvent(client, ctxA, {
        eventName: "order.created",
        dedupeKey: "order:ORD-A-1",
        payload: {
          orderId: "ORD-A-1",
          total: 125,
          customerName: "Alpha Retail",
          currency: "USD",
          orderDate: "2026-12-21",
        },
      }),
    );
    expect(duplicate).toBeNull();

    await forTenant(ctxB, (client) =>
      insertOutboxEvent(client, ctxB, {
        eventName: "sales.threshold_reached",
        dedupeKey: "threshold:2026-12:1000",
        payload: { month: "2026-12", total: 1500, threshold: 1000, currency: "USD" },
      }),
    );

    // A transaction that fails after writing the outbox row leaves no event.
    await expect(
      forTenant(ctxA, async (client) => {
        await insertOutboxEvent(client, ctxA, {
          eventName: "order.created",
          dedupeKey: "order:ORD-A-ROLLED-BACK",
          payload: {
            orderId: "ORD-A-ROLLED-BACK",
            total: 999,
            customerName: "Rollback Retail",
            currency: "USD",
            orderDate: "2026-12-21",
          },
        });
        throw new Error("simulated constraint failure");
      }),
    ).rejects.toThrow(/simulated constraint failure/);

    const recentA = await listRecentEvents(ctxA, { limit: 20 });
    expect(recentA).toHaveLength(1);
    expect(recentA[0]).toMatchObject({
      eventId: eventA!.eventId,
      eventName: "order.created",
      payload: {
        orderId: "ORD-A-1",
        total: 125,
        customerName: "Alpha Retail",
        currency: "USD",
        orderDate: "2026-12-21",
      },
    });

    const recentB = await listRecentEvents(ctxB, { limit: 20 });
    expect(recentB).toHaveLength(1);
    expect(recentB[0]?.eventName).toBe("sales.threshold_reached");
    expect(JSON.stringify(recentA)).not.toContain("ORD-B");

    const filteredA = await listRecentEvents(ctxA, { limit: 20, eventName: "sales.threshold_reached" });
    expect(filteredA).toHaveLength(0);
    setSqlDriverForTesting(null);
  });
});

// ============================================================================
// Step 15: client-reachable demo seed (admin helper)
// ============================================================================

interface SeedTableRow extends Record<string, unknown> {
  org_id: string;
}

function createSeedTestDriver() {
  // The seed test runs as the least-privilege stockroom_connector role. Its
  // table grants are parsed from the committed db/migrations files by
  // vitest.config.ts, so a missing GRANT fails this test just like live Neon.
  const connectorGrants = JSON.parse(env.TEST_CONNECTOR_GRANTS || "{}") as Record<
    string,
    string[]
  >;
  const requireConnectorPrivilege = (schemaTable: string, privilege: string) => {
    const allowed = connectorGrants[schemaTable] ?? [];
    if (!allowed.includes(privilege)) {
      const error = new Error(
        `permission denied for table ${schemaTable.split(".").pop()}`,
      ) as Error & { code?: string };
      error.code = "42501";
      throw error;
    }
  };
  const tables: Record<string, SeedTableRow[]> = {
    customers: [
      {
        org_id: "org_demo_stockroom",
        customer_id: "CUST-DEMO-1",
        name: "Demo Customer",
        email: "demo@example.com",
        city: "Seattle",
      },
    ],
    categories: [
      { org_id: "org_demo_stockroom", category_id: "CAT-DEMO-1", name: "Demo Category", tax_rate: 0.08 },
    ],
    products: [
      {
        org_id: "org_demo_stockroom",
        product_id: "SKU-DEMO-1",
        category_id: "CAT-DEMO-1",
        name: "Demo Product",
        catalog_price: 25,
      },
    ],
    orders: [
      {
        org_id: "org_demo_stockroom",
        order_id: "ORD-DEMO-1",
        customer_id: "CUST-DEMO-1",
        order_date: "2025-01-15",
        status: "completed",
      },
    ],
    order_items: [
      {
        org_id: "org_demo_stockroom",
        order_id: "ORD-DEMO-1",
        line_number: 1,
        product_id: "SKU-DEMO-1",
        quantity: 2,
        unit_price: 25,
      },
    ],
    company_settings: [
      {
        org_id: "org_demo_stockroom",
        currency: "USD",
        fiscal_year_start_month: 1,
        sales_threshold: 1000,
        updated_at: "2025-01-01T00:00:00.000Z",
      },
    ],
    flat_sales: [
      {
        org_id: "org_demo_stockroom",
        row_id: 1,
        order_id: "ORD-DEMO-1",
        order_date: "2025-01-15",
        order_status: "completed",
        customer_id: "CUST-DEMO-1",
        customer_name: "Demo Customer",
        customer_email: "demo@example.com",
        customer_city: "Seattle",
        product_sku: "SKU-DEMO-1",
        product_name: "Demo Product",
        category_name: "Demo Category",
        category_tax_rate: 0.08,
        unit_price: 25,
        quantity: 2,
      },
    ],
  };
  const transactionTenants: Array<{ table: string; tenantId: string }> = [];

  const driver = async (
    _connectionString: string,
    _bindingName: TenantDatabaseBinding,
  ): Promise<ManagedSqlClient> => {
    let inTx = false;
    let tenantId: string | null = null;
    return {
      async query<R extends Record<string, unknown> = Record<string, unknown>>(
        rawText: string,
        values: unknown[] = [],
      ): Promise<SqlQueryResult<R>> {
        const sql = rawText.replace(/\s+/g, " ").trim();
        const upper = sql.toUpperCase();
        if (upper === "BEGIN") {
          inTx = true;
          tenantId = null;
          return { rows: [], rowCount: 0 };
        }
        if (upper === "COMMIT" || upper === "ROLLBACK") {
          inTx = false;
          tenantId = null;
          return { rows: [], rowCount: 0 };
        }
        if (upper.startsWith("SELECT SET_CONFIG('APP.TENANT_ID'")) {
          if (!inTx) throw new Error("set_config requires a transaction");
          tenantId = String(values[0] ?? "");
          return { rows: [{ set_config: tenantId } as unknown as R], rowCount: 1 };
        }
        if (!tenantId) throw new Error("RLS fail-closed: app.tenant_id is not set");

        const rls = (table: string) =>
          tables[table].filter((row) => row.org_id === tenantId && row.org_id === String(values[0]));

        if (upper.startsWith("SELECT CUSTOMER_ID, NAME, EMAIL, CITY FROM PUBLIC.CUSTOMERS")) {
          requireConnectorPrivilege("public.customers", "SELECT");
          return { rows: rls("customers") as unknown as R[], rowCount: rls("customers").length };
        }
        if (upper.startsWith("SELECT CUSTOMER_ID, NAME FROM PUBLIC.CUSTOMERS")) {
          requireConnectorPrivilege("public.customers", "SELECT");
          const rows = rls("customers").slice(0, 3).map((row) => ({ customer_id: row.customer_id, name: row.name }));
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }
        if (upper.startsWith("SELECT CATEGORY_ID, NAME, TAX_RATE")) {
          requireConnectorPrivilege("public.categories", "SELECT");
          return { rows: rls("categories") as unknown as R[], rowCount: rls("categories").length };
        }
        if (upper.startsWith("SELECT PRODUCT_ID, CATEGORY_ID, NAME, CATALOG_PRICE")) {
          requireConnectorPrivilege("public.products", "SELECT");
          return { rows: rls("products") as unknown as R[], rowCount: rls("products").length };
        }
        if (upper.startsWith("SELECT PRODUCT_ID, NAME, CATALOG_PRICE")) {
          requireConnectorPrivilege("public.products", "SELECT");
          const rows = rls("products").slice(0, 3).map((row) => ({
            product_id: row.product_id,
            name: row.name,
            catalog_price: row.catalog_price,
          }));
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }
        if (upper.startsWith("SELECT ORDER_ID, CUSTOMER_ID, ORDER_DATE, STATUS FROM PUBLIC.ORDERS")) {
          requireConnectorPrivilege("public.orders", "SELECT");
          return { rows: rls("orders") as unknown as R[], rowCount: rls("orders").length };
        }
        if (upper.startsWith("SELECT ORDER_ID, LINE_NUMBER, PRODUCT_ID, QUANTITY, UNIT_PRICE")) {
          requireConnectorPrivilege("public.order_items", "SELECT");
          return { rows: rls("order_items") as unknown as R[], rowCount: rls("order_items").length };
        }
        if (upper.includes("FROM STAGING.FLAT_SALES") && upper.startsWith("SELECT ROW_ID")) {
          requireConnectorPrivilege("staging.flat_sales", "SELECT");
          return { rows: rls("flat_sales") as unknown as R[], rowCount: rls("flat_sales").length };
        }
        if (upper.startsWith("SELECT COUNT(*)::INT AS COUNT FROM STAGING.FLAT_SALES")) {
          requireConnectorPrivilege("staging.flat_sales", "SELECT");
          const count = rls("flat_sales").length;
          return { rows: [{ count } as unknown as R], rowCount: 1 };
        }

        const insert = (
          schemaTable: string,
          table: string,
          orgId: string,
          exists: (row: SeedTableRow) => boolean,
          create: () => SeedTableRow,
        ) => {
          requireConnectorPrivilege(schemaTable, "INSERT");
          if (orgId !== tenantId) throw new Error(`RLS WITH CHECK violation on ${table}`);
          transactionTenants.push({ table, tenantId });
          if (tables[table].some((row) => row.org_id === orgId && exists(row))) {
            return { rows: [], rowCount: 0 };
          }
          tables[table].push({ ...create(), org_id: orgId });
          return { rows: [], rowCount: 1 };
        };

        if (upper.startsWith("INSERT INTO PUBLIC.CUSTOMERS")) {
          return insert("public.customers", "customers", String(values[0]), (r) => r.customer_id === values[1], () => ({
            org_id: String(values[0]),
            customer_id: String(values[1]),
            name: String(values[2]),
            email: String(values[3]),
            city: String(values[4]),
          })) as SqlQueryResult<R>;
        }
        if (upper.startsWith("INSERT INTO PUBLIC.CATEGORIES")) {
          return insert("public.categories", "categories", String(values[0]), (r) => r.category_id === values[1], () => ({
            org_id: String(values[0]),
            category_id: String(values[1]),
            name: String(values[2]),
            tax_rate: Number(values[3]),
          })) as SqlQueryResult<R>;
        }
        if (upper.startsWith("INSERT INTO PUBLIC.PRODUCTS")) {
          return insert("public.products", "products", String(values[0]), (r) => r.product_id === values[1], () => ({
            org_id: String(values[0]),
            product_id: String(values[1]),
            category_id: String(values[2]),
            name: String(values[3]),
            catalog_price: Number(values[4]),
          })) as SqlQueryResult<R>;
        }
        if (upper.startsWith("INSERT INTO PUBLIC.ORDERS")) {
          return insert("public.orders", "orders", String(values[0]), (r) => r.order_id === values[1], () => ({
            org_id: String(values[0]),
            order_id: String(values[1]),
            customer_id: String(values[2]),
            order_date: String(values[3]),
            status: String(values[4]),
          })) as SqlQueryResult<R>;
        }
        if (upper.startsWith("INSERT INTO PUBLIC.ORDER_ITEMS")) {
          return insert("public.order_items", "order_items", String(values[0]), (r) => r.order_id === values[1] && r.line_number === values[2], () => ({
            org_id: String(values[0]),
            order_id: String(values[1]),
            line_number: Number(values[2]),
            product_id: String(values[3]),
            quantity: Number(values[4]),
            unit_price: Number(values[5]),
          })) as SqlQueryResult<R>;
        }
        if (upper.startsWith("INSERT INTO STAGING.FLAT_SALES")) {
          return insert("staging.flat_sales", "flat_sales", String(values[1]), (r) => r.row_id === values[0], () => ({
            org_id: String(values[1]),
            row_id: Number(values[0]),
            order_id: String(values[2]),
            order_date: String(values[3]),
            order_status: String(values[4]),
            customer_id: String(values[5]),
            customer_name: String(values[6]),
            customer_email: String(values[7]),
            customer_city: String(values[8]),
            product_sku: String(values[9]),
            product_name: String(values[10]),
            category_name: String(values[11]),
            category_tax_rate: Number(values[12]),
            unit_price: Number(values[13]),
            quantity: Number(values[14]),
          })) as SqlQueryResult<R>;
        }
        if (upper.startsWith("INSERT INTO PUBLIC.COMPANY_SETTINGS")) {
          return insert("public.company_settings", "company_settings", String(values[0]), () => true, () => ({
            org_id: String(values[0]),
            currency: "USD",
            fiscal_year_start_month: 1,
            sales_threshold: 1000,
            updated_at: new Date().toISOString(),
          })) as SqlQueryResult<R>;
        }

        throw new Error(`Seed test driver does not understand SQL: ${sql.slice(0, 160)}`);
      },
      async end() {},
    };
  };
  return { driver, tables, transactionTenants };
}

describe("Step 15: client-reachable demo seed", () => {
  it("copies the public demo dataset into an empty tenant under forced RLS and is idempotent", async () => {
    const seed = createSeedTestDriver();
    setSqlDriverForTesting(seed.driver);
    try {
      const target = tenantContext("org-empty-seed", `user-admin-${idSuffix()}`);
      const first = await seedDemoDataForTenant(target);
      expect(first.alreadyHadData).toBe(false);
      expect(first.inserted).toMatchObject({
        customers: 1,
        categories: 1,
        products: 1,
        orders: 1,
        orderItems: 1,
        stagingFlatSales: 1,
      });
      expect(first.samples.customers[0]?.customerId).toBe("CUST-DEMO-1");
      expect(first.samples.products[0]?.productId).toBe("SKU-DEMO-1");

      const seededRows = Object.values(seed.tables)
        .flat()
        .filter((row) => row.org_id === target.orgId);
      expect(seededRows.length).toBeGreaterThan(0);
      // Demo tenant still has exactly its own original rows.
      expect(seed.tables.customers.filter((row) => row.org_id === "org_demo_stockroom")).toHaveLength(1);

      const second = await seedDemoDataForTenant(target);
      expect(second.alreadyHadData).toBe(true);
      expect(second.inserted.customers).toBe(0);
      expect(second.samples.customers[0]?.customerId).toBe("CUST-DEMO-1");
      expect(seed.tables.customers.filter((row) => row.org_id === target.orgId)).toHaveLength(1);
    } finally {
      setSqlDriverForTesting(null);
    }
  });
});

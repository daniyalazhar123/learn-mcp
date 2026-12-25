import {
  applyD1Migrations,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getUserStateStub,
  setSqlDriverForTesting,
  tenantObjectName,
  type ManagedSqlClient,
  type SqlQueryResult,
  type TenantDatabaseBinding,
} from "../src/server";
import { DRAFT_TTL_MS, WRITE_RATE_LIMIT_MAX, type UserState } from "../src/user-state";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

// ============================================================================
// Lightweight RLS-enforcing in-memory Postgres driver for deterministic Step 11
// Durable Object + MCP end-to-end tests inside the Cloudflare Workers runtime.
// ============================================================================

interface TestEventOutboxRow {
  org_id: string;
  event_id: string;
  event_name: string;
  dedupe_key: string;
  payload: unknown;
  occurred_at: string;
  published_at: string | null;
}

interface TestDb {
  customers: Array<{ org_id: string; customer_id: string; name: string; email: string; city: string }>;
  products: Array<{ org_id: string; product_id: string; name: string; catalog_price: number }>;
  orders: Array<{ org_id: string; order_id: string; customer_id: string; order_date: string; status: string }>;
  order_items: Array<{
    org_id: string;
    order_id: string;
    line_number: number;
    product_id: string;
    quantity: number;
    unit_price: number;
  }>;
  company_settings: Array<{ org_id: string; currency: string; sales_threshold: number }>;
  event_outbox: TestEventOutboxRow[];
}

const testDb: TestDb = {
  customers: [],
  products: [],
  orders: [],
  order_items: [],
  company_settings: [],
  event_outbox: [],
};

function createDraftTestSqlDriver() {
  return async (
    _connectionString: string,
    _bindingName: TenantDatabaseBinding,
  ): Promise<ManagedSqlClient> => {
    let txTenantId: string | null = null;
    let inTx = false;

    return {
      async query<R extends Record<string, unknown> = Record<string, unknown>>(
        rawText: string,
        values: unknown[] = [],
      ): Promise<SqlQueryResult<R>> {
        const sql = rawText.replace(/\s+/g, " ").trim();

        if (/^BEGIN$/i.test(sql)) {
          inTx = true;
          txTenantId = null;
          return { rows: [], rowCount: 0 };
        }
        if (/^(COMMIT|ROLLBACK)$/i.test(sql)) {
          inTx = false;
          txTenantId = null;
          return { rows: [], rowCount: 0 };
        }
        if (/^SELECT set_config\('app\.tenant_id'/i.test(sql)) {
          if (!inTx) throw new Error("set_config requires transaction");
          txTenantId = String(values[0] ?? "");
          return { rows: [{ set_config: txTenantId } as unknown as R], rowCount: 1 };
        }

        if (/FROM public\.customers WHERE org_id = \$1 AND customer_id = \$2/i.test(sql)) {
          const rows = testDb.customers.filter(
            (c) => c.org_id === txTenantId && c.org_id === values[0] && c.customer_id === values[1],
          );
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        if (/FROM public\.products WHERE org_id = \$1 AND product_id = ANY\(\$2::text\[\]\)/i.test(sql)) {
          const skus = Array.isArray(values[1]) ? values[1].map(String) : [];
          const rows = testDb.products.filter(
            (p) => p.org_id === txTenantId && p.org_id === values[0] && skus.includes(p.product_id),
          );
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        if (/INSERT INTO public\.orders/i.test(sql)) {
          const orgId = String(values[0]);
          if (orgId !== txTenantId) throw new Error("RLS WITH CHECK violation on orders");
          testDb.orders.push({
            org_id: orgId,
            order_id: String(values[1]),
            customer_id: String(values[2]),
            order_date: String(values[3]),
            status: String(values[4]),
          });
          return { rows: [], rowCount: 1 };
        }

        if (/INSERT INTO public\.order_items/i.test(sql)) {
          const orgId = String(values[0]);
          if (orgId !== txTenantId) throw new Error("RLS WITH CHECK violation on order_items");
          testDb.order_items.push({
            org_id: orgId,
            order_id: String(values[1]),
            line_number: Number(values[2]),
            product_id: String(values[3]),
            quantity: Number(values[4]),
            unit_price: Number(values[5]),
          });
          return { rows: [], rowCount: 1 };
        }

        if (/FROM public\.company_settings/i.test(sql)) {
          const orgId = String(values[0]);
          const rows = testDb.company_settings.filter(
            (s) => s.org_id === txTenantId && s.org_id === orgId,
          );
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        if (/SELECT COALESCE\(SUM\(oi\.quantity \* oi\.unit_price\)/i.test(sql)) {
          const orgId = String(values[0]);
          const month = String(values[1]).slice(0, 7);
          const total = testDb.order_items
            .filter((item) => item.org_id === txTenantId && item.org_id === orgId)
            .filter((item) => {
              const order = testDb.orders.find(
                (o) => o.org_id === item.org_id && o.order_id === item.order_id,
              );
              return (
                order !== undefined &&
                order.org_id === orgId &&
                order.order_date.slice(0, 7) === month &&
                ["pending", "completed", "shipped"].includes(order.status)
              );
            })
            .reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
          return { rows: [{ total: Math.round(total * 100) / 100 } as unknown as R], rowCount: 1 };
        }

        if (/INSERT INTO public\.event_outbox/i.test(sql)) {
          const orgId = String(values[0]);
          if (orgId !== txTenantId) throw new Error("RLS WITH CHECK violation on event_outbox");
          const eventId = String(values[1]);
          const dedupeKey = String(values[4 - 1]);
          if (
            testDb.event_outbox.some(
              (event) => event.org_id === orgId && event.dedupe_key === dedupeKey,
            )
          ) {
            return { rows: [], rowCount: 0 };
          }
          const now = new Date().toISOString();
          testDb.event_outbox.push({
            org_id: orgId,
            event_id: eventId,
            event_name: String(values[2]),
            dedupe_key: dedupeKey,
            payload: JSON.parse(String(values[4])) as unknown,
            occurred_at: now,
            published_at: null,
          });
          return {
            rows: [{ event_id: eventId, occurred_at: now } as unknown as R],
            rowCount: 1,
          };
        }

        if (/UPDATE public\.event_outbox SET published_at = now\(\)/i.test(sql)) {
          const orgId = String(values[0]);
          const ids = new Set((values[1] as string[]) ?? []);
          let count = 0;
          for (const event of testDb.event_outbox) {
            if (event.org_id === txTenantId && event.org_id === orgId && ids.has(event.event_id)) {
              event.published_at = new Date().toISOString();
              count++;
            }
          }
          return { rows: [], rowCount: count };
        }

        throw new Error(`Unexpected SQL in durable-objects.test.ts: ${sql}`);
      },
      async end() {},
    };
  };
}

// ============================================================================
// OAuth + MCP Helpers (mirrors isolation.test.ts end-to-end auth flow)
// ============================================================================

function mergeCookies(existing: string, response: Response): string {
  const jar = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) jar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];
  for (const header of setCookies) {
    const first = header.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq > 0) jar.set(first.slice(0, eq), first.slice(eq + 1));
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function registerOAuthClient() {
  const redirectUri = "https://client.example/callback";
  const res = await SELF.fetch("https://example.com/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Step 11 DO Test Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect([200, 201]).toContain(res.status);
  const body = (await res.json()) as { client_id: string };
  return { clientId: body.client_id, redirectUri };
}

async function createAuthedUser(opts: {
  clientId: string;
  redirectUri: string;
  email: string;
  name: string;
}) {
  const verifier = `pkce-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = await pkceChallenge(verifier);
  const state = crypto.randomUUID();

  const authUrl = new URL("https://example.com/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", opts.clientId);
  authUrl.searchParams.set("redirect_uri", opts.redirectUri);
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "https://example.com/mcp");

  const authorizeRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(authorizeRes.status).toBe(302);
  const loginLocation = authorizeRes.headers.get("location")!;
  const loginQuery = new URL(loginLocation, "https://example.com").search.slice(1);

  const signUpRes = await SELF.fetch("https://example.com/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: "https://example.com",
    },
    body: JSON.stringify({
      name: opts.name,
      email: opts.email,
      password: "Password1234!",
      oauth_query: loginQuery,
    }),
  });
  expect(signUpRes.status).toBe(200);
  const cookie = mergeCookies("", signUpRes);
  let stepBody = (await signUpRes.json()) as { url?: string };
  let nextUrl = new URL(stepBody.url!, "https://example.com");

  if (nextUrl.pathname === "/consent") {
    const consentRes = await SELF.fetch("https://example.com/api/auth/oauth2/consent", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: "https://example.com",
        cookie,
      },
      body: JSON.stringify({ accept: true, oauth_query: nextUrl.search.slice(1) }),
    });
    expect(consentRes.status).toBe(200);
    stepBody = (await consentRes.json()) as { url?: string };
    nextUrl = new URL(stepBody.url!, "https://example.com");
  }

  const code = nextUrl.searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tokenRes = await SELF.fetch("https://example.com/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: opts.clientId,
      code,
      redirect_uri: opts.redirectUri,
      code_verifier: verifier,
      resource: "https://example.com/mcp",
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokenBody = (await tokenRes.json()) as { access_token: string };

  const userRow = await env.AUTH_DB.prepare(
    `SELECT u."id" AS userId, m."organizationId" AS orgId
     FROM "user" u
     INNER JOIN "member" m ON m."userId" = u."id"
     WHERE lower(u."email") = ?
     LIMIT 1`,
  )
    .bind(opts.email.toLowerCase())
    .first<{ userId: string; orgId: string }>();
  expect(userRow).toBeTruthy();

  return {
    userId: userRow!.userId,
    orgId: userRow!.orgId,
    accessToken: tokenBody.access_token,
  };
}

async function mcpPost(accessToken: string, payload: Record<string, unknown>) {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  let parsed: Record<string, unknown>;
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
      .pop();
    parsed = dataLine ? (JSON.parse(dataLine) as Record<string, unknown>) : {};
  } else {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }
  return { status: res.status, body: parsed };
}

async function callTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  id = crypto.randomUUID(),
) {
  return mcpPost(accessToken, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

// ============================================================================
// Test Suite: Step 11 UserState Durable Object, Draft Tools, Rate Limit, Alarm
// ============================================================================

let oauthClient: { clientId: string; redirectUri: string };
let repA: { userId: string; orgId: string; accessToken: string };
let repB: { userId: string; orgId: string; accessToken: string };
let burstUser: { userId: string; orgId: string; accessToken: string };

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  setSqlDriverForTesting(createDraftTestSqlDriver());

  oauthClient = await registerOAuthClient();
  repA = await createAuthedUser({
    clientId: oauthClient.clientId,
    redirectUri: oauthClient.redirectUri,
    email: "rep-a@stockroom-do.example",
    name: "Rep Alpha",
  });
  repB = await createAuthedUser({
    clientId: oauthClient.clientId,
    redirectUri: oauthClient.redirectUri,
    email: "rep-b@stockroom-do.example",
    name: "Rep Beta",
  });
  burstUser = await createAuthedUser({
    clientId: oauthClient.clientId,
    redirectUri: oauthClient.redirectUri,
    email: "burst@stockroom-do.example",
    name: "Burst Tester",
  });

  // Seed Neon catalog & customers for Rep Alpha and Rep Beta
  testDb.customers.push(
    {
      org_id: repA.orgId,
      customer_id: "CUST-A1",
      name: "Alpha Retail",
      email: "buyer@alpharetail.example",
      city: "Seattle",
    },
    {
      org_id: repB.orgId,
      customer_id: "CUST-B1",
      name: "Beta Wholesale",
      email: "buyer@betawholesale.example",
      city: "Austin",
    },
  );
  testDb.products.push(
    { org_id: repA.orgId, product_id: "SKU-A1", name: "Thermal Printer", catalog_price: 120.5 },
    { org_id: repA.orgId, product_id: "SKU-A2", name: "Label Roll Pack", catalog_price: 15.0 },
    { org_id: repB.orgId, product_id: "SKU-B1", name: "Barcode Scanner", catalog_price: 89.0 },
  );
});

afterAll(() => {
  setSqlDriverForTesting(null);
});

describe("Step 11: UserState Durable Object isolation (same userId in two companies)", () => {
  it("never shares a UserState object between two companies even when userId is identical", async () => {
    const sameUserId = "user-identical-99";
    const ctxOrgA = { orgId: "org-company-alpha", userId: sameUserId };
    const ctxOrgB = { orgId: "org-company-beta", userId: sameUserId };

    expect(tenantObjectName(ctxOrgA, "user")).toBe("org:org-company-alpha:user:user-identical-99");
    expect(tenantObjectName(ctxOrgB, "user")).toBe("org:org-company-beta:user:user-identical-99");
    expect(tenantObjectName(ctxOrgA, "user")).not.toBe(tenantObjectName(ctxOrgB, "user"));

    const stubA = getUserStateStub(ctxOrgA);
    const stubB = getUserStateStub(ctxOrgB);

    await stubA.addToDraft({
      customerId: "CUST-ALPHA",
      items: [{ productId: "SKU-ALPHA", quantity: 4 }],
    });

    // Same userId in Company B must NOT see Company A's draft order.
    const draftInB = await stubB.viewDraft();
    expect(draftInB).toBeNull();

    // Exhaust Company A's rate limit for this userId; Company B must stay completely unaffected.
    for (let i = 0; i < WRITE_RATE_LIMIT_MAX; i++) {
      const res = await stubA.consumeWriteRateLimit("add_to_draft");
      expect(res.allowed).toBe(true);
    }
    const blockedInA = await stubA.consumeWriteRateLimit("add_to_draft");
    expect(blockedInA.allowed).toBe(false);

    const allowedInB = await stubB.consumeWriteRateLimit("add_to_draft");
    expect(allowedInB.allowed).toBe(true);
    expect(allowedInB.remaining).toBe(WRITE_RATE_LIMIT_MAX - 1);

    // Clean up alarm from stubA
    await stubA.clearDraft();
  });
});

describe("Step 11: Draft order tools through stateless /mcp", () => {
  it("exposes draft tools with accurate annotations and zero org_id/user_id inputs", async () => {
    const res = await mcpPost(repA.accessToken, {
      jsonrpc: "2.0",
      id: "list-tools-11",
      method: "tools/list",
    });
    expect(res.status).toBe(200);
    const tools = (res.body.result as { tools: Array<{ name: string; annotations?: Record<string, boolean>; inputSchema?: { properties?: Record<string, unknown> } }> }).tools;

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const tool = byName.get(name);
      expect(tool, `Expected tool ${name} to be registered`).toBeTruthy();
      const props = Object.keys(tool!.inputSchema?.properties ?? {});
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("user_id");
      expect(props).not.toContain("userId");
    }

    expect(byName.get("view_draft")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("add_to_draft")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("clear_draft")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("submit_draft")?.annotations?.readOnlyHint).toBe(false);
  });

  it("builds a draft over multiple messages, preserves it on Neon error, and clears only after Neon save", async () => {
    // 1. Starts empty
    const initial = await callTool(repA.accessToken, "view_draft");
    const initialResult = initial.body.result as { structuredContent: { hasDraft: boolean; draft: unknown } };
    expect(initialResult.structuredContent.hasDraft).toBe(false);
    expect(initialResult.structuredContent.draft).toBeNull();

    // 2. Message 1: start draft with wrong (other company's) customerId and 1 item
    const add1 = await callTool(repA.accessToken, "add_to_draft", {
      customerId: "CUST-B1", // belongs to Company B, not A!
      items: [{ productId: "SKU-A1", quantity: 2 }],
    });
    expect((add1.body.result as { isError?: boolean }).isError).not.toBe(true);

    // 3. Message 2: add another SKU and increment SKU-A1 without repeating customerId
    const add2 = await callTool(repA.accessToken, "add_to_draft", {
      items: [
        { productId: "SKU-A1", quantity: 1 },
        { productId: "SKU-A2", quantity: 4 },
      ],
    });
    const add2Draft = (add2.body.result as { structuredContent: { draft: { customerId: string; lineCount: number; totalUnits: number; items: Array<{ productId: string; quantity: number }> } } }).structuredContent.draft;
    expect(add2Draft.customerId).toBe("CUST-B1");
    expect(add2Draft.lineCount).toBe(2);
    expect(add2Draft.totalUnits).toBe(7);
    expect(add2Draft.items).toEqual([
      { productId: "SKU-A1", quantity: 3 },
      { productId: "SKU-A2", quantity: 4 },
    ]);

    // Rep B must never see Rep A's draft
    const repBView = await callTool(repB.accessToken, "view_draft");
    expect((repBView.body.result as { structuredContent: { hasDraft: boolean } }).structuredContent.hasDraft).toBe(false);

    // 4. submit_draft fails against Neon because CUST-B1 is not in Rep A's company -> draft MUST be preserved!
    const failedSubmit = await callTool(repA.accessToken, "submit_draft");
    const failedResult = failedSubmit.body.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(failedResult.isError).toBe(true);
    expect(failedResult.content[0].text).toContain("preserved");

    const stillThere = await callTool(repA.accessToken, "view_draft");
    expect((stillThere.body.result as { structuredContent: { hasDraft: boolean; draft: { totalUnits: number } } }).structuredContent.hasDraft).toBe(true);
    expect((stillThere.body.result as { structuredContent: { draft: { totalUnits: number } } }).structuredContent.draft.totalUnits).toBe(7);

    // 5. Fix customerId to Rep A's valid customer and submit -> saves to Neon AND clears draft
    await callTool(repA.accessToken, "add_to_draft", { customerId: "CUST-A1" });
    const ordersBefore = testDb.orders.length;

    const okSubmit = await callTool(repA.accessToken, "submit_draft");
    const okResult = okSubmit.body.result as {
      isError?: boolean;
      structuredContent: {
        draftCleared: boolean;
        order: { orderId: string; customerId: string; totalUnits: number; orderTotal: number };
      };
    };
    expect(okResult.isError).not.toBe(true);
    expect(okResult.structuredContent.draftCleared).toBe(true);
    expect(okResult.structuredContent.order.customerId).toBe("CUST-A1");
    expect(okResult.structuredContent.order.totalUnits).toBe(7);
    // 3 * 120.50 + 4 * 15.00 = 361.50 + 60.00 = 421.50
    expect(okResult.structuredContent.order.orderTotal).toBe(421.5);
    expect(testDb.orders.length).toBe(ordersBefore + 1);

    // 6. Draft is now cleared
    const afterSubmit = await callTool(repA.accessToken, "view_draft");
    expect((afterSubmit.body.result as { structuredContent: { hasDraft: boolean } }).structuredContent.hasDraft).toBe(false);

    // 7. clear_draft discards a new draft and is idempotent when already empty
    await callTool(repA.accessToken, "add_to_draft", {
      customerId: "CUST-A1",
      items: [{ productId: "SKU-A2", quantity: 1 }],
    });
    const preview1 = await callTool(repA.accessToken, "clear_draft");
    const clearToken1 = (preview1.body.result as { structuredContent: { confirmationToken: string; requiresConfirmation: boolean } }).structuredContent.confirmationToken;
    expect(clearToken1).toBeTruthy();
    expect((preview1.body.result as { structuredContent: { requiresConfirmation: boolean } }).structuredContent.requiresConfirmation).toBe(true);
    const cleared1 = await callTool(repA.accessToken, "clear_draft", { confirmationToken: clearToken1 });
    expect((cleared1.body.result as { structuredContent: { cleared: boolean; previousLineCount: number } }).structuredContent).toEqual({
      organizationName: expect.any(String),
      cleared: true,
      previousLineCount: 1,
    });
    const preview2 = await callTool(repA.accessToken, "clear_draft");
    const clearToken2 = (preview2.body.result as { structuredContent: { confirmationToken: string } }).structuredContent.confirmationToken;
    expect(clearToken2).toBeTruthy();
    const cleared2 = await callTool(repA.accessToken, "clear_draft", { confirmationToken: clearToken2 });
    expect((cleared2.body.result as { structuredContent: { cleared: boolean; previousLineCount: number } }).structuredContent.cleared).toBe(false);
  });
});

describe("Step 11: Exact per-user write rate limit (20/min) under simultaneous parallel calls", () => {
  it("allows exactly 20 out of 25 truly simultaneous write calls, returns retry-after guidance, and never blocks reads or other users", async () => {
    const totalCalls = 25;

    // Fire 25 truly simultaneous write-tool calls via Promise.all against /mcp
    const responses = await Promise.all(
      Array.from({ length: totalCalls }, (_, idx) =>
        callTool(
          burstUser.accessToken,
          "add_to_draft",
          { items: [{ productId: "SKU-A1", quantity: 1 }] },
          `burst-${idx}`,
        ),
      ),
    );

    const successes = responses.filter(
      (r) => r.status === 200 && (r.body.result as { isError?: boolean })?.isError !== true,
    );
    const rateLimited = responses.filter((r) => {
      const res = r.body.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
      return res?.isError === true && /Rate limit exceeded/i.test(res.content?.[0]?.text ?? "");
    });

    expect(successes.length).toBe(WRITE_RATE_LIMIT_MAX);
    expect(rateLimited.length).toBe(totalCalls - WRITE_RATE_LIMIT_MAX);

    // Verify recoverable retry guidance in the error text
    const errorText = ((rateLimited[0].body.result as { content: Array<{ text: string }> }).content[0].text);
    expect(errorText).toMatch(/Wait \d+ second\(s\) and retry after /);

    // Another write tool (clear_draft / submit_draft / create_order) is also blocked while quota is full
    const blockedClear = await callTool(burstUser.accessToken, "clear_draft");
    expect((blockedClear.body.result as { isError?: boolean }).isError).toBe(true);
    expect(((blockedClear.body.result as { content: Array<{ text: string }> }).content[0].text)).toContain(
      "Rate limit exceeded",
    );

    // Read-only view_draft STILL works and shows exact quantity = 20 (strong consistency!)
    const viewDuringLimit = await callTool(burstUser.accessToken, "view_draft");
    const viewResult = viewDuringLimit.body.result as {
      isError?: boolean;
      structuredContent: { hasDraft: boolean; draft: { totalUnits: number } };
    };
    expect(viewResult.isError).not.toBe(true);
    expect(viewResult.structuredContent.hasDraft).toBe(true);
    expect(viewResult.structuredContent.draft.totalUnits).toBe(WRITE_RATE_LIMIT_MAX);

    // Another user (repB) is completely unaffected by burstUser's rate limit
    const repBWrite = await callTool(repB.accessToken, "add_to_draft", {
      customerId: "CUST-B1",
      items: [{ productId: "SKU-B1", quantity: 1 }],
    });
    expect((repBWrite.body.result as { isError?: boolean }).isError).not.toBe(true);

    // Clean up drafts & alarms directly on DO stubs
    await getUserStateStub({ orgId: burstUser.orgId, userId: burstUser.userId }).clearDraft();
    await getUserStateStub({ orgId: repB.orgId, userId: repB.userId }).clearDraft();
  });
});

describe("Step 11: 24-hour alarm cleanup for stale drafts", () => {
  it("schedules a 24-hour alarm, preserves fresh drafts on early wakeup, and clears expired drafts when alarm fires", async () => {
    const alarmCtx = { orgId: "org-alarm-test", userId: "user-alarm-1" };
    const stub = getUserStateStub(alarmCtx);

    const beforeAdd = Date.now();
    await stub.addToDraft({
      customerId: "CUST-A1",
      items: [{ productId: "SKU-A1", quantity: 2 }],
    });

    // 1. Alarm is scheduled ~24 hours in the future
    const scheduledAlarm = await runInDurableObject(stub, async (_instance: UserState, state) => {
      return state.storage.getAlarm();
    });
    expect(scheduledAlarm).not.toBeNull();
    expect(scheduledAlarm!).toBeGreaterThanOrEqual(beforeAdd + DRAFT_TTL_MS - 5_000);
    expect(scheduledAlarm!).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS + 5_000);

    // 2. Early alarm invocation keeps a non-expired draft intact and reschedules the alarm
    const earlyRan = await runDurableObjectAlarm(stub);
    expect(earlyRan).toBe(true);
    const stillFresh = await stub.viewDraft();
    expect(stillFresh).not.toBeNull();
    expect(stillFresh?.totalUnits).toBe(2);

    // 3. Simulate 24 hours passing by backdating expires_at, then trigger the Durable Object alarm
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      state.storage.sql.exec("UPDATE draft_order SET expires_at = ? WHERE id = 1", Date.now() - 1_000);
      await state.storage.setAlarm(Date.now() + 10);
    });

    const expiredRan = await runDurableObjectAlarm(stub);
    expect(expiredRan).toBe(true);

    const afterAlarm = await stub.viewDraft();
    expect(afterAlarm).toBeNull();

    // 4. clearDraft cancels any scheduled alarm
    await stub.addToDraft({ customerId: "CUST-A1", items: [{ productId: "SKU-A1", quantity: 1 }] });
    await stub.clearDraft();
    const alarmAfterClear = await runInDurableObject(stub, async (_instance: UserState, state) => {
      return state.storage.getAlarm();
    });
    expect(alarmAfterClear).toBeNull();
  });
});

import { applyD1Migrations, env, SELF, type D1Migration } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClientMetadataFetcher } from "../src/index";
import { BUSINESS_QUESTIONS, withPgClient } from "../src/server";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      DATABASE_URL: string;
    }
  }
}

const DEMO_ORG_ID = "org_demo_stockroom";

// Computes an RFC 7636 S256 PKCE code_challenge from a verifier.
async function pkceChallenge(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function extractCookieHeader(response: Response): string {
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = getSetCookie ? getSetCookie.call(response.headers) : [response.headers.get("set-cookie") ?? ""];
  return cookies
    .filter(Boolean)
    .map((header) => header.split(";")[0])
    .join("; ");
}

async function registerTestClient(clientName: string, redirectUri = "https://client.example/callback") {
  const res = await SELF.fetch("https://example.com/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid profile email offline_access sales:read",
    }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { client_id: string };
  expect(data.client_id).toBeTruthy();
  return { clientId: data.client_id, redirectUri };
}

async function obtainAccessToken(options: {
  clientId: string;
  redirectUri: string;
  email: string;
  password: string;
  name?: string;
  mode: "signup" | "signin";
}) {
  const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = await pkceChallenge(verifier);
  const state = crypto.randomUUID();

  const authUrl = new URL("https://example.com/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("scope", "openid profile email sales:read");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "https://example.com/mcp");

  const authorizeRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(authorizeRes.status).toBe(302);
  const loginLocation = authorizeRes.headers.get("location");
  expect(loginLocation).toContain("/login?");
  const loginQuery = new URL(loginLocation!, "https://example.com").search.slice(1);

  const authEndpoint =
    options.mode === "signup"
      ? "https://example.com/api/auth/sign-up/email"
      : "https://example.com/api/auth/sign-in/email";
  const authRes = await SELF.fetch(authEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: "https://example.com",
    },
    body: JSON.stringify({
      email: options.email,
      password: options.password,
      ...(options.mode === "signup" ? { name: options.name ?? "Test User" } : {}),
      oauth_query: loginQuery,
    }),
  });
  expect(authRes.status).toBe(200);
  const cookie = extractCookieHeader(authRes);
  expect(cookie).toBeTruthy();
  let stepBody = (await authRes.json()) as { url?: string };
  expect(stepBody.url).toBeTruthy();

  let nextUrl = new URL(stepBody.url!, "https://example.com");
  if (nextUrl.pathname === "/consent") {
    const consentRes = await SELF.fetch("https://example.com/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.com", cookie },
      body: JSON.stringify({ accept: true, oauth_query: nextUrl.search.slice(1) }),
    });
    expect(consentRes.status).toBe(200);
    stepBody = (await consentRes.json()) as { url?: string };
    expect(stepBody.url).toBeTruthy();
    nextUrl = new URL(stepBody.url!, "https://example.com");
  }

  expect(nextUrl.origin + nextUrl.pathname).toBe(options.redirectUri);
  expect(nextUrl.searchParams.get("state")).toBe(state);
  const code = nextUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await SELF.fetch("https://example.com/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: verifier,
      resource: "https://example.com/mcp",
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string };
  expect(tokens.access_token).toBeTruthy();

  const userRow = await env.AUTH_DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?`)
    .bind(options.email)
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();

  const memberRow = await env.AUTH_DB.prepare(
    `SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
  )
    .bind(userRow!.id)
    .first<{ organizationId: string; role: string }>();
  expect(memberRow?.organizationId).toBeTruthy();

  return {
    accessToken: tokens.access_token,
    userId: userRow!.id,
    orgId: memberRow!.organizationId,
    role: memberRow!.role,
  };
}

async function callMcp(
  accessToken: string,
  method: string,
  params: Record<string, unknown> | undefined,
  id: string,
) {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line: string) => line.startsWith("data:"));
  return {
    status: response.status,
    body: JSON.parse(dataLine ? dataLine.slice(5) : text),
  };
}

function callTool(accessToken: string, tool: string, args: Record<string, unknown>, id: string) {
  return callMcp(accessToken, "tools/call", { name: tool, arguments: args }, id);
}

// Seeds both isolated test companies (Alice = demo copy, Bob = tiny distinct dataset)
// over a single Postgres connection by pipelining statements inside one transaction.
async function seedTestOrgs(aliceOrgId: string, bobOrgId: string) {
  await withPgClient(async (client) => {
    try {
      await Promise.all([
        client.query("BEGIN"),
        // Alice: copy demo company data across all 5 normalized 3NF tables
        client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = $2`,
          [aliceOrgId, DEMO_ORG_ID],
        ),
        client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           SELECT $1, category_id, name, tax_rate FROM public.categories WHERE org_id = $2`,
          [aliceOrgId, DEMO_ORG_ID],
        ),
        client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
           SELECT $1, product_id, category_id, name, catalog_price FROM public.products WHERE org_id = $2`,
          [aliceOrgId, DEMO_ORG_ID],
        ),
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           SELECT $1, order_id, customer_id, order_date, status FROM public.orders WHERE org_id = $2`,
          [aliceOrgId, DEMO_ORG_ID],
        ),
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           SELECT $1, order_id, line_number, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $2`,
          [aliceOrgId, DEMO_ORG_ID],
        ),
        client.query(
          `INSERT INTO staging.flat_sales (
             row_id, org_id, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_sku, product_name, category_name, category_tax_rate,
             unit_price, quantity
           )
           SELECT
             (SELECT COALESCE(MAX(row_id), 0) FROM staging.flat_sales) + ROW_NUMBER() OVER (ORDER BY row_id),
             $1, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_sku, product_name, category_name, category_tax_rate,
             unit_price, quantity
           FROM staging.flat_sales
           WHERE org_id = $2`,
          [aliceOrgId, DEMO_ORG_ID],
        ),
        // Bob: distinct single-customer dataset for cross-tenant isolation proofs
        client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'CUST-BETA-1', 'Beta Exclusive Corp', 'buyer@betaexclusive.example', 'Miami')`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           VALUES ($1, 'CAT-BETA', 'Specialty Logistics', 0.0600)`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
           VALUES ($1, 'SKU-BETA-1', 'CAT-BETA', 'Custom Pallet Crate', 333.00)`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ORD-BETA-001', 'CUST-BETA-1', '2025-10-15', 'completed')`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           VALUES ($1, 'ORD-BETA-001', 1, 'SKU-BETA-1', 3, 333.00)`,
          [bobOrgId],
        ),
        client.query("COMMIT"),
      ]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }, env.DATABASE_URL);
}

async function cleanupTestOrgs(orgIds: string[]) {
  if (orgIds.length === 0) return;
  await withPgClient(async (client) => {
    try {
      await Promise.all([
        client.query("BEGIN"),
        client.query(`DELETE FROM staging.flat_sales WHERE org_id = ANY($1::text[])`, [orgIds]),
        client.query(`DELETE FROM public.order_items WHERE org_id = ANY($1::text[])`, [orgIds]),
        client.query(`DELETE FROM public.orders WHERE org_id = ANY($1::text[])`, [orgIds]),
        client.query(`DELETE FROM public.products WHERE org_id = ANY($1::text[])`, [orgIds]),
        client.query(`DELETE FROM public.categories WHERE org_id = ANY($1::text[])`, [orgIds]),
        client.query(`DELETE FROM public.customers WHERE org_id = ANY($1::text[])`, [orgIds]),
        client.query("COMMIT"),
      ]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }, env.DATABASE_URL);
}

let alice!: Awaited<ReturnType<typeof obtainAccessToken>>;
let bob!: Awaited<ReturnType<typeof obtainAccessToken>>;
const createdOrgIds: string[] = [];

beforeAll(async () => {
  expect(env.DATABASE_URL?.trim()).toBeTruthy();
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

  const client = await registerTestClient("Step 05 Vitest Client");
  alice = await obtainAccessToken({
    clientId: client.clientId,
    redirectUri: client.redirectUri,
    email: "alice@acme.example",
    password: "StrongPassword!123",
    name: "Alice Admin",
    mode: "signup",
  });
  bob = await obtainAccessToken({
    clientId: client.clientId,
    redirectUri: client.redirectUri,
    email: "bob@beta.example",
    password: "StrongPassword!456",
    name: "Bob Buyer",
    mode: "signup",
  });

  createdOrgIds.push(alice.orgId, bob.orgId);
  await seedTestOrgs(alice.orgId, bob.orgId);
}, 30_000);

afterAll(async () => {
  await cleanupTestOrgs(createdOrgIds);
}, 30_000);

describe("step 05 OAuth discovery, security headers, and CIMD protection", () => {
  it("returns 404 on unknown paths and 401 with RFC 9728 header on unauthenticated /mcp", async () => {
    const rootRes = await SELF.fetch("https://example.com/");
    expect(rootRes.status).toBe(404);

    const mcpRes = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "unauth-1", method: "tools/list" }),
    });
    expect(mcpRes.status).toBe(401);
    const challenge = mcpRes.headers.get("www-authenticate");
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      'resource_metadata="https://example.com/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("publishes RFC 9728 and RFC 8414 metadata advertising sales:read and CIMD", async () => {
    const prmRes = await SELF.fetch("https://example.com/.well-known/oauth-protected-resource/mcp");
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(prm.resource).toBe("https://example.com/mcp");
    expect(prm.authorization_servers).toEqual(["https://example.com/api/auth"]);
    expect(prm.scopes_supported).toContain("sales:read");

    const asRes = await SELF.fetch("https://example.com/.well-known/oauth-authorization-server/api/auth");
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      client_id_metadata_document_supported?: boolean;
      code_challenge_methods_supported: string[];
      registration_endpoint?: string;
    };
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.code_challenge_methods_supported).toContain("S256");
    expect(asMeta.registration_endpoint).toBe("https://example.com/api/auth/oauth2/register");
  });

  it("enforces Origin checks, HTML security headers, and CIMD redirect/SSRF rules", async () => {
    const badOrigin = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(badOrigin.status).toBe(403);

    const loginRes = await SELF.fetch("https://example.com/login");
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
    expect(loginRes.headers.get("cache-control")).toBe("no-store");
    expect(loginRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    const forgedConsent = await SELF.fetch("https://example.com/consent?client_id=forged");
    expect(forgedConsent.status).toBe(400);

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

describe("step 05 real Postgres migrations, 3NF constraints, and copy on purpose", () => {
  it("records all four numbered migrations in public.schema_migrations", async () => {
    const versions = await withPgClient(async (client) => {
      const res = await client.query<{ version: string }>(
        `SELECT version FROM public.schema_migrations ORDER BY version ASC`,
      );
      return res.rows.map((r) => r.version);
    }, env.DATABASE_URL);

    expect(versions).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
    ]);
  }, 15_000);

  it("enforces cross-tenant foreign keys, CHECK constraints, UNIQUE constraints, and preserves unit_price", async () => {
    await withPgClient(async (client) => {
      await client.query("BEGIN");
      try {
        // 1. Cross-tenant FK must fail: Alice's company cannot reference Bob's customer_id.
        await client.query("SAVEPOINT sp_fk");
        await expect(
          client.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ORD-CROSS-TENANT', 'CUST-BETA-1', '2025-12-01', 'pending')`,
            [alice.orgId],
          ),
        ).rejects.toMatchObject({ code: "23503" });
        await client.query("ROLLBACK TO SAVEPOINT sp_fk");

        // 2. CHECK constraint must reject non-positive quantity or unit_price.
        await client.query("SAVEPOINT sp_chk");
        await expect(
          client.query(
            `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
             VALUES ($1, 'ORD-2025-001', 99, 'SKU-101', 0, 42.00)`,
            [alice.orgId],
          ),
        ).rejects.toMatchObject({ code: "23514" });
        await client.query("ROLLBACK TO SAVEPOINT sp_chk");

        // 3. UNIQUE constraint must reject duplicate customer email within the same company.
        await client.query("SAVEPOINT sp_uniq");
        await expect(
          client.query(
            `INSERT INTO public.customers (org_id, customer_id, name, email, city)
             VALUES ($1, 'CUST-DUP', 'Duplicate Email Co', 'orders@northwindgrocers.example', 'Seattle')`,
            [alice.orgId],
          ),
        ).rejects.toMatchObject({ code: "23505" });
        await client.query("ROLLBACK TO SAVEPOINT sp_uniq");

        // 4. Deliberate copy on purpose: raising catalog_price must NOT change historical unit_price.
        await client.query("SAVEPOINT sp_price");
        await client.query(
          `UPDATE public.products SET catalog_price = 99.00 WHERE org_id = $1 AND product_id = 'SKU-102'`,
          [alice.orgId],
        );
        const historic = await client.query<{ unit_price: string }>(
          `SELECT unit_price::text FROM public.order_items
           WHERE org_id = $1 AND order_id = 'ORD-2025-001' AND product_id = 'SKU-102'`,
          [alice.orgId],
        );
        expect(historic.rows[0]?.unit_price).toBe("18.00");
        await client.query("ROLLBACK TO SAVEPOINT sp_price");
      } finally {
        await client.query("ROLLBACK");
      }
    }, env.DATABASE_URL);
  }, 15_000);
});

describe("step 05 read-only MCP tools, fixed SQL, and tenant isolation", () => {
  it("registers the four read-only tools without notes tools or raw SQL/org_id inputs", async () => {
    const res = await callMcp(alice.accessToken, "tools/list", undefined, "list-1");
    expect(res.status).toBe(200);
    const tools = res.body.result.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      const propNames = Object.keys(tool.inputSchema?.properties ?? {});
      expect(propNames).not.toContain("sql");
      expect(propNames).not.toContain("query");
      expect(propNames).not.toContain("orgId");
      expect(propNames).not.toContain("org_id");
      expect(propNames).not.toContain("userId");
    }
  });

  it("describes the normalized 3NF schema and staging tables with composite org_id keys", async () => {
    const [res, publicOnly] = await Promise.all([
      callTool(alice.accessToken, "describe_schema", { includeStaging: true }, "schema-1"),
      callTool(alice.accessToken, "describe_schema", { includeStaging: false }, "schema-2"),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.result.isError).not.toBe(true);

    const sc = res.body.result.structuredContent as {
      tables: Array<{
        schema: string;
        table: string;
        constraints: Array<{ type: string; definition: string }>;
        companyRowCount: number | null;
      }>;
      seedHint: string | null;
    };
    expect(sc.seedHint).toBeNull();

    const publicTables = sc.tables.filter((t) => t.schema === "public").map((t) => t.table).sort();
    expect(publicTables).toEqual(["categories", "customers", "order_items", "orders", "products"]);

    for (const table of sc.tables.filter((t) => t.schema === "public")) {
      const pk = table.constraints.find((c) => c.type === "PRIMARY KEY");
      expect(pk?.definition).toContain("PRIMARY KEY (org_id,");
    }

    const stagingTables = sc.tables.filter((t) => t.schema === "staging").map((t) => t.table).sort();
    expect(stagingTables).toEqual(["flat_sales", "order_lines_2nf", "orders_2nf", "sales_1nf"]);

    const publicOnlyTables = (
      publicOnly.body.result.structuredContent as { tables: Array<{ schema: string }> }
    ).tables;
    expect(publicOnlyTables.every((t) => t.schema === "public")).toBe(true);
  }, 15_000);

  it.each(BUSINESS_QUESTIONS)(
    "answers business question %s accurately for Alice's company",
    async (question) => {
      const res = await callTool(
        alice.accessToken,
        "answer_business_question",
        { question, limit: 10 },
        `q-${question}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.result.isError).not.toBe(true);
      const sc = res.body.result.structuredContent as {
        question: string;
        organizationId: string;
        rowCount: number;
        rows: Record<string, unknown>[];
      };
      expect(sc.question).toBe(question);
      expect(sc.organizationId).toBe(alice.orgId);
      expect(sc.rowCount).toBeGreaterThan(0);

      if (question === "monthly_revenue") {
        expect(sc.rowCount).toBe(12);
      }
      if (question === "price_change_impact") {
        const sku102 = sc.rows.find((r) => r.product_id === "SKU-102");
        expect(sku102).toBeDefined();
        expect(sku102?.min_historical_unit_price).toBe(18);
        expect(sku102?.current_catalog_price).toBe(21);
        expect(Number(sku102?.revenue_difference)).toBeGreaterThan(0);
      }
      if (question === "customers_without_completed_orders") {
        expect(sc.rows.some((r) => r.customer_id === "CUST-008")).toBe(true);
      }
      if (question === "products_never_ordered") {
        expect(sc.rows.some((r) => r.product_id === "SKU-501")).toBe(true);
      }
    },
    15_000,
  );

  it("compares flat vs. normalized designs and surfaces city, 1NF, price-drift, and delete/insert anomalies", async () => {
    const res = await callTool(alice.accessToken, "compare_designs", { comparison: "all" }, "cmp-1");
    expect(res.status).toBe(200);
    expect(res.body.result.isError).not.toBe(true);

    const sc = res.body.result.structuredContent as {
      hasData: boolean;
      findings: Array<{
        topic: string;
        flatResult: Record<string, unknown>[];
        normalizedResult: Record<string, unknown>[];
      }>;
    };
    expect(sc.hasData).toBe(true);
    expect(sc.findings.map((f) => f.topic)).toEqual([
      "customer_cities",
      "product_revenue",
      "catalog_price_drift",
      "deleted_order_impact",
    ]);

    const cities = sc.findings.find((f) => f.topic === "customer_cities")!;
    expect(cities.flatResult).toHaveLength(1);
    expect(cities.flatResult[0].customer_id).toBe("CUST-001");
    expect(cities.flatResult[0].cities_in_flat_table).toEqual(["Portland", "Seattle"]);
    expect(cities.normalizedResult[0].authoritative_city).toBe("Portland");

    const products = sc.findings.find((f) => f.topic === "product_revenue")!;
    expect(products.flatResult.some((r) => String(r.product_sku).includes(","))).toBe(true);
    expect(products.flatResult.filter((r) => r.product_sku === "SKU-102").length).toBe(2);

    const deleteImpact = sc.findings.find((f) => f.topic === "deleted_order_impact")!;
    expect(deleteImpact.flatResult.some((r) => r.customer_id === "CUST-008")).toBe(true);
    expect(deleteImpact.normalizedResult.some((r) => r.id === "SKU-501")).toBe(true);
  }, 15_000);

  it("isolates sales queries strictly by verified company org_id", async () => {
    const [bobRes, aliceRes] = await Promise.all([
      callTool(
        bob.accessToken,
        "answer_business_question",
        { question: "best_customers", limit: 10 },
        "iso-bob",
      ),
      callTool(
        alice.accessToken,
        "answer_business_question",
        { question: "best_customers", limit: 25 },
        "iso-alice",
      ),
    ]);
    expect(bobRes.status).toBe(200);
    const bobRows = (
      bobRes.body.result.structuredContent as { rows: Array<{ customer_name: string; total_spend: number }> }
    ).rows;
    expect(bobRows).toHaveLength(1);
    expect(bobRows[0].customer_name).toBe("Beta Exclusive Corp");
    expect(bobRows[0].total_spend).toBe(999);

    expect(aliceRes.status).toBe(200);
    const aliceRows = (
      aliceRes.body.result.structuredContent as { rows: Array<{ customer_name: string }> }
    ).rows;
    expect(aliceRows.some((r) => r.customer_name === "Beta Exclusive Corp")).toBe(false);
    expect(aliceRows.some((r) => r.customer_name === "Northwind Grocers")).toBe(true);
  }, 15_000);

  it("enforces live D1 admin roles and immediate revocation on member removal", async () => {
    // Alice starts as admin of her personal company.
    const adminOk = await callTool(alice.accessToken, "list_company_members", {}, "role-1");
    expect(adminOk.status).toBe(200);
    expect(adminOk.body.result.isError).not.toBe(true);

    // Demoting Alice in D1 takes effect on the very next call with the same token.
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(alice.userId, alice.orgId)
      .run();
    const demoted = await callTool(alice.accessToken, "list_company_members", {}, "role-2");
    expect(demoted.status).toBe(200);
    expect(demoted.body.result.isError).toBe(true);
    expect(demoted.body.result.content[0].text).toContain("403 Forbidden");

    // Removing Bob from his company in D1 rejects his next /mcp call with HTTP 403.
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(bob.userId, bob.orgId)
      .run();
    const removed = await callTool(bob.accessToken, "describe_schema", {}, "revoked-1");
    expect(removed.status).toBe(403);
  });
});

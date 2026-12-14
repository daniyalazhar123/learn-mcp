import { applyD1Migrations, env, SELF, type D1Migration } from "cloudflare:test";
import { Client, type ClientConfig } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClientMetadataFetcher } from "../src/index";
import {
  BUSINESS_QUESTIONS,
  COMPARE_DESIGNS_SQL,
  CREATE_ORDER_LOOKUP_CUSTOMER_SQL,
  CREATE_ORDER_LOOKUP_PRODUCTS_SQL,
  DESCRIBE_SCHEMA_COUNTS_SQL,
  forTenant,
  getHyperdriveClientConfig,
  LIST_ORDERS_SQL,
  NOT_FOUND_CUSTOMER_MESSAGE,
  NOT_FOUND_PRODUCTS_MESSAGE,
  QUESTION_SPECS,
  SALES_SUMMARY_SQL,
  SALES_SUMMARY_TOTALS_SQL,
  SERVER_BUSINESS_QUERIES,
} from "../src/server";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      TEST_HYPERDRIVE_CONFIGURED: string;
      TEST_OWNER_DATABASE_URL: string;
      TEST_SERVER_SOURCE: string;
      TEST_WRANGLER_CONFIG: string;
    }
  }
}

const DEMO_ORG_ID = "org_demo_stockroom";

const ALL_TENANT_TABLES = [
  { schema: "public", table: "customers" },
  { schema: "public", table: "categories" },
  { schema: "public", table: "products" },
  { schema: "public", table: "orders" },
  { schema: "public", table: "order_items" },
  { schema: "staging", table: "flat_sales" },
  { schema: "staging", table: "sales_1nf" },
  { schema: "staging", table: "orders_2nf" },
  { schema: "staging", table: "order_lines_2nf" },
] as const;

const BUSINESS_TABLES_FOR_MATRIX = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
] as const;

// Helper to open a short-lived pg.Client with an error listener for test setup/audits.
async function withDirectClient<T>(
  configOrUrl: string | ClientConfig,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client(
    typeof configOrUrl === "string" ? { connectionString: configOrUrl } : configOrUrl,
  );
  let ending = false;
  client.on("error", (err) => {
    if (ending) return;
    console.error("Test Postgres client error:", err.message);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    ending = true;
    await client.end().catch(() => {});
  }
}

// Checks whether a SQL query string includes an explicit org_id filter in its WHERE clause.
// Used as part of the book lesson 19.12 query-level check that catches missing WHERE org_id
// filters even when RLS would otherwise mask the bug in a data matrix test.
function findQueriesMissingOrgIdWhereFilter(queries: Record<string, string>): string[] {
  const offenders: string[] = [];
  for (const [name, sql] of Object.entries(queries)) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    // Every SELECT in a UNION ALL branch must also carry its own WHERE ... org_id = $1
    const branches = normalized.split(/\bUNION ALL\b/i);
    const allBranchesScoped = branches.every((branch) =>
      /\bWHERE\b[\s\S]*?(?:\b[a-z_]+\.)?org_id\s*=\s*\$1\b/i.test(branch),
    );
    if (!allBranchesScoped) {
      offenders.push(name);
    }
  }
  return offenders;
}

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
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] })
    .getSetCookie;
  const cookies = getSetCookie
    ? getSetCookie.call(response.headers)
    : [response.headers.get("set-cookie") ?? ""];
  return cookies
    .filter(Boolean)
    .map((header) => header.split(";")[0])
    .join("; ");
}

async function registerTestClient(
  clientName: string,
  redirectUri = "https://client.example/callback",
) {
  const res = await SELF.fetch("https://example.com/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid profile email offline_access sales:read sales:write",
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
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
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

function callTool(
  accessToken: string,
  tool: string,
  args: Record<string, unknown>,
  id: string,
) {
  return callMcp(accessToken, "tools/call", { name: tool, arguments: args }, id);
}

// Seeds Alice (copy of demo dataset) and Bob (distinct Beta Exclusive dataset)
// while obeying FORCE ROW LEVEL SECURITY by setting app.tenant_id per transaction.
async function seedTestOrgs(ownerUrl: string, aliceOrgId: string, bobOrgId: string) {
  await withDirectClient(ownerUrl, async (client) => {
    // Transaction 1: read demo company rows under app.tenant_id = org_demo_stockroom.
    await client.query("BEGIN");
    let demo: {
      customers: Array<{ customer_id: string; name: string; email: string; city: string }>;
      categories: Array<{ category_id: string; name: string; tax_rate: string }>;
      products: Array<{
        product_id: string;
        category_id: string;
        name: string;
        catalog_price: string;
      }>;
      orders: Array<{
        order_id: string;
        customer_id: string;
        order_date: string;
        status: string;
      }>;
      orderItems: Array<{
        order_id: string;
        line_number: number;
        product_id: string;
        quantity: number;
        unit_price: string;
      }>;
      flatSales: Array<{
        row_id: number;
        order_id: string;
        order_date: string;
        order_status: string;
        customer_id: string;
        customer_name: string;
        customer_email: string;
        customer_city: string;
        product_sku: string;
        product_name: string;
        category_name: string;
        category_tax_rate: string;
        unit_price: string;
        quantity: number;
      }>;
    };
    try {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [DEMO_ORG_ID]);
      const [customers, categories, products, orders, orderItems, flatSales] = await Promise.all([
        client.query(`SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1`, [DEMO_ORG_ID]),
        client.query(`SELECT category_id, name, tax_rate FROM public.categories WHERE org_id = $1`, [DEMO_ORG_ID]),
        client.query(`SELECT product_id, category_id, name, catalog_price FROM public.products WHERE org_id = $1`, [DEMO_ORG_ID]),
        client.query(`SELECT order_id, customer_id, order_date::text AS order_date, status FROM public.orders WHERE org_id = $1`, [DEMO_ORG_ID]),
        client.query(`SELECT order_id, line_number, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1`, [DEMO_ORG_ID]),
        client.query(
          `SELECT row_id, order_id, order_date::text AS order_date, order_status,
                  customer_id, customer_name, customer_email, customer_city,
                  product_sku, product_name, category_name, category_tax_rate,
                  unit_price, quantity
           FROM staging.flat_sales WHERE org_id = $1`,
          [DEMO_ORG_ID],
        ),
      ]);
      demo = {
        customers: customers.rows,
        categories: categories.rows,
        products: products.rows,
        orders: orders.rows,
        orderItems: orderItems.rows,
        flatSales: flatSales.rows,
      };
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    expect(demo.customers.length).toBeGreaterThan(0);
    expect(demo.orders.length).toBeGreaterThan(10);

    // Transaction 2: bulk-populate Alice's company under app.tenant_id = aliceOrgId
    // using jsonb_to_recordset so all 6 tables insert in a single pipelined round-trip.
    await client.query("BEGIN");
    try {
      await Promise.all([
        client.query(`SELECT set_config('app.tenant_id', $1, true)`, [aliceOrgId]),
        client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           SELECT $1, customer_id, name, email, city
           FROM jsonb_to_recordset($2::jsonb)
             AS t(customer_id text, name text, email text, city text)`,
          [aliceOrgId, JSON.stringify(demo.customers)],
        ),
        client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           SELECT $1, category_id, name, tax_rate
           FROM jsonb_to_recordset($2::jsonb)
             AS t(category_id text, name text, tax_rate numeric)`,
          [aliceOrgId, JSON.stringify(demo.categories)],
        ),
        client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
           SELECT $1, product_id, category_id, name, catalog_price
           FROM jsonb_to_recordset($2::jsonb)
             AS t(product_id text, category_id text, name text, catalog_price numeric)`,
          [aliceOrgId, JSON.stringify(demo.products)],
        ),
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           SELECT $1, order_id, customer_id, order_date, status
           FROM jsonb_to_recordset($2::jsonb)
             AS t(order_id text, customer_id text, order_date date, status text)`,
          [aliceOrgId, JSON.stringify(demo.orders)],
        ),
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           SELECT $1, order_id, line_number, product_id, quantity, unit_price
           FROM jsonb_to_recordset($2::jsonb)
             AS t(order_id text, line_number int, product_id text, quantity int, unit_price numeric)`,
          [aliceOrgId, JSON.stringify(demo.orderItems)],
        ),
        client.query(
          `INSERT INTO staging.flat_sales (
             row_id, org_id, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_sku, product_name, category_name, category_tax_rate,
             unit_price, quantity
           )
           SELECT
             row_id, $1, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_sku, product_name, category_name, category_tax_rate,
             unit_price, quantity
           FROM jsonb_to_recordset($2::jsonb) AS t(
             row_id int, order_id text, order_date date, order_status text,
             customer_id text, customer_name text, customer_email text, customer_city text,
             product_sku text, product_name text, category_name text, category_tax_rate numeric,
             unit_price numeric, quantity int
           )`,
          [aliceOrgId, JSON.stringify(demo.flatSales)],
        ),
        client.query("COMMIT"),
      ]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    // Transaction 3: populate Bob's isolated company under app.tenant_id = bobOrgId (pipelined).
    await client.query("BEGIN");
    try {
      await Promise.all([
        client.query(`SELECT set_config('app.tenant_id', $1, true)`, [bobOrgId]),
        client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'CUST-BETA-1', 'Beta Exclusive Corp', 'buyer@betaexclusive.example', 'Miami')`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           VALUES ($1, 'CAT-BETA', 'Beta Specialty', 0.0700)`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
           VALUES ($1, 'SKU-BETA-1', 'CAT-BETA', 'Beta Titanium Crate', 500.00)`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ORD-BETA-1', 'CUST-BETA-1', '2025-11-15', 'completed')`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
           VALUES ($1, 'ORD-BETA-1', 1, 'SKU-BETA-1', 2, 500.00)`,
          [bobOrgId],
        ),
        client.query(
          `INSERT INTO staging.flat_sales (
             row_id, org_id, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_sku, product_name, category_name, category_tax_rate,
             unit_price, quantity
           ) VALUES (
             1, $1, 'ORD-BETA-1', '2025-11-15', 'completed',
             'CUST-BETA-1', 'Beta Exclusive Corp', 'buyer@betaexclusive.example', 'Miami',
             'SKU-BETA-1', 'Beta Titanium Crate', 'Beta Specialty', 0.0700, 500.00, 2
           )`,
          [bobOrgId],
        ),
        client.query("COMMIT"),
      ]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

async function cleanupTestOrgs(ownerUrl: string, orgIds: string[]) {
  await withDirectClient(ownerUrl, async (client) => {
    for (const orgId of orgIds) {
      await client.query("BEGIN");
      try {
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
        await Promise.all([
          client.query(`DELETE FROM public.order_items WHERE org_id = $1`, [orgId]),
          client.query(`DELETE FROM public.orders WHERE org_id = $1`, [orgId]),
          client.query(`DELETE FROM public.products WHERE org_id = $1`, [orgId]),
          client.query(`DELETE FROM public.categories WHERE org_id = $1`, [orgId]),
          client.query(`DELETE FROM public.customers WHERE org_id = $1`, [orgId]),
          client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [orgId]),
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    }
  });
}

function stripLineComments(source: string): string {
  return source
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
}

describe("Step 06: Static boundaries, Wrangler config & query-level org_id audit", () => {
  it("configures wrangler.jsonc for learn-mcp-step-06 with HYPERDRIVE and no secrets or nodejs_compat", () => {
    const cfg = stripLineComments(env.TEST_WRANGLER_CONFIG);
    expect(cfg).toContain('"name": "learn-mcp-step-06"');
    expect(cfg).toContain('"database_name": "learn-mcp-step-06-auth"');
    expect(cfg).toContain('"binding": "HYPERDRIVE"');
    expect(cfg).not.toContain('"nodejs_compat"');
    expect(cfg).not.toContain("DATABASE_URL");
    expect(cfg).not.toMatch(/postgresql:\/\/[^<\s"]+?:[^<\s"]+@/);
  });

  it("reaches Neon exclusively through HYPERDRIVE and opens pg.Client only inside forTenant", () => {
    const src = stripLineComments(env.TEST_SERVER_SOURCE);
    expect(src).not.toMatch(/\bDATABASE_URL\b/);
    expect(src).toContain("workerEnv.HYPERDRIVE");
    const newClientMatches = src.match(/\bnew Client\s*\(/g) ?? [];
    expect(newClientMatches).toHaveLength(1);
    expect(src).toContain("SELECT set_config('app.tenant_id', $1, true)");
  });

  it("enforces explicit WHERE org_id = $1 on every business query and catches a planted query missing it", () => {
    // 1) All real queries in SERVER_BUSINESS_QUERIES pass the query-level check.
    expect(findQueriesMissingOrgIdWhereFilter(SERVER_BUSINESS_QUERIES)).toEqual([]);

    // 2) Demonstrate planted bug #3: a tool query missing org_id in its WHERE clause
    //    is caught immediately by the query-level check (even though RLS would hide it).
    const plantedBugQueries = {
      ...SERVER_BUSINESS_QUERIES,
      planted_missing_org_filter: `
        SELECT o.order_id, o.customer_id
        FROM public.orders o
        WHERE o.status = 'completed'
      `,
    };
    expect(findQueriesMissingOrgIdWhereFilter(plantedBugQueries)).toEqual([
      "planted_missing_org_filter",
    ]);
  });

  it("refuses HTTP redirects in CIMD metadata fetcher to prevent SSRF", async () => {
    const fetcher = createClientMetadataFetcher(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://internal.example/secret" },
        }),
    );
    await expect(fetcher("https://client.example/metadata.json")).rejects.toThrow(/redirect/i);
  });
});

describe("Step 06: Production Neon MCP Server (Hyperdrive, Tools, Forced RLS & Data Matrix)", () => {
  let alice!: { accessToken: string; userId: string; orgId: string; role: string };
  let bob!: { accessToken: string; userId: string; orgId: string; role: string };
  let clientId!: string;
  let redirectUri!: string;

  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

    if (env.TEST_HYPERDRIVE_CONFIGURED !== "true" || !env.TEST_OWNER_DATABASE_URL) {
      throw new Error(
        "Step 06 tests require a real Postgres database configured in .dev.vars:\n" +
          "  - CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (stockroom_app connector role)\n" +
          "  - OWNER_DATABASE_URL (owner role for migrations/seeding/audits)",
      );
    }

    const client = await registerTestClient("Step 06 Test Client");
    clientId = client.clientId;
    redirectUri = client.redirectUri;

    const runId = crypto.randomUUID().slice(0, 8);
    alice = await obtainAccessToken({
      clientId,
      redirectUri,
      email: `alice-${runId}@northwind.example`,
      password: "StrongPassword123!",
      name: "Alice Admin",
      mode: "signup",
    });
    bob = await obtainAccessToken({
      clientId,
      redirectUri,
      email: `bob-${runId}@beta.example`,
      password: "StrongPassword123!",
      name: "Bob Admin",
      mode: "signup",
    });

    await seedTestOrgs(env.TEST_OWNER_DATABASE_URL, alice.orgId, bob.orgId);
  });

  afterAll(async () => {
    if (env.TEST_OWNER_DATABASE_URL && alice?.orgId && bob?.orgId) {
      await cleanupTestOrgs(env.TEST_OWNER_DATABASE_URL, [alice.orgId, bob.orgId]);
    }
  });

  describe("Least-privilege role, Forced RLS & Lesson 19.10 Postgres hardening", () => {
    it("verifies stockroom_app has rolbypassrls = false and no superuser/DDL attributes", async () => {
      await withDirectClient(env.TEST_OWNER_DATABASE_URL, async (client) => {
        const res = await client.query<{
          rolname: string;
          rolcanlogin: boolean;
          rolsuper: boolean;
          rolcreatedb: boolean;
          rolcreaterole: boolean;
          rolbypassrls: boolean;
        }>(
          `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
           FROM pg_roles
           WHERE rolname = 'stockroom_app'`,
        );
        expect(res.rows).toHaveLength(1);
        const role = res.rows[0];
        expect(role.rolcanlogin).toBe(true);
        expect(role.rolbypassrls).toBe(false);
        expect(role.rolsuper).toBe(false);
        expect(role.rolcreatedb).toBe(false);
        expect(role.rolcreaterole).toBe(false);
      });
    });

    it("prevents stockroom_app from changing the schema (no DDL)", async () => {
      await expect(
        forTenant({ orgId: alice.orgId }, async (client) => {
          await client.query(`CREATE TABLE public.should_not_exist (id int)`);
        }),
      ).rejects.toMatchObject({ code: "42501" });
    });

    it("enforces ENABLE and FORCE ROW LEVEL SECURITY with USING and WITH CHECK on every business and staging table", async () => {
      await withDirectClient(env.TEST_OWNER_DATABASE_URL, async (client) => {
        const rlsRes = await client.query<{
          schema: string;
          table_name: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(
          `SELECT n.nspname AS schema, c.relname AS table_name, c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c
           INNER JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'r'
             AND n.nspname IN ('public', 'staging')
             AND c.relname <> 'schema_migrations'`,
        );
        const rlsMap = new Map(
          rlsRes.rows.map((r) => [`${r.schema}.${r.table_name}`, r]),
        );

        for (const { schema, table } of ALL_TENANT_TABLES) {
          const entry = rlsMap.get(`${schema}.${table}`);
          expect(entry, `Missing table ${schema}.${table}`).toBeDefined();
          expect(entry!.relrowsecurity).toBe(true);
          expect(entry!.relforcerowsecurity).toBe(true);
        }

        const polRes = await client.query<{
          schemaname: string;
          tablename: string;
          policyname: string;
          roles: string[];
          cmd: string;
          qual: string | null;
          with_check: string | null;
        }>(
          `SELECT schemaname, tablename, policyname, roles, cmd, qual, with_check
           FROM pg_policies
           WHERE schemaname IN ('public', 'staging')
             AND policyname = 'tenant_isolation'`,
        );
        const polMap = new Map(
          polRes.rows.map((p) => [`${p.schemaname}.${p.tablename}`, p]),
        );

        for (const { schema, table } of ALL_TENANT_TABLES) {
          const pol = polMap.get(`${schema}.${table}`);
          expect(pol, `Missing policy on ${schema}.${table}`).toBeDefined();
          expect(pol!.cmd).toBe("ALL");
          // Policy must apply to all roles (PUBLIC), not only stockroom_app.
          expect(pol!.roles).toContain("public");
          expect(pol!.qual).toContain("current_setting('app.tenant_id'");
          expect(pol!.with_check).toContain("current_setting('app.tenant_id'");
        }
      });
    });

    it("closes lesson 19.10 gaps: no TRUNCATE for either role, no reachable SECURITY DEFINER functions, unsafe views, or materialized views", async () => {
      await withDirectClient(env.TEST_OWNER_DATABASE_URL, async (client) => {
        // 1) Neither stockroom_app nor current_user (owner) has TRUNCATE privilege.
        for (const table of BUSINESS_TABLES_FOR_MATRIX) {
          const privRes = await client.query<{
            connector_truncate: boolean;
            owner_truncate: boolean;
          }>(
            `SELECT
               has_table_privilege('stockroom_app', $1, 'TRUNCATE') AS connector_truncate,
               has_table_privilege(current_user, $1, 'TRUNCATE') AS owner_truncate`,
            [table],
          );
          expect(privRes.rows[0].connector_truncate, `connector TRUNCATE on ${table}`).toBe(false);
          expect(privRes.rows[0].owner_truncate, `owner TRUNCATE on ${table}`).toBe(false);
        }

        // 2) Actual TRUNCATE attempt as owner fails (privilege revoked + trigger).
        await expect(client.query(`TRUNCATE TABLE public.order_items`)).rejects.toMatchObject({
          code: "42501",
        });

        // 3) Zero reachable SECURITY DEFINER functions in public/staging for stockroom_app.
        const secDefRes = await client.query<{ proname: string }>(
          `SELECT p.proname
           FROM pg_proc p
           INNER JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname IN ('public', 'staging')
             AND p.prosecdef = true
             AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
        );
        expect(secDefRes.rows).toEqual([]);

        // 4) Zero reachable views lacking security_invoker=true, and zero materialized views.
        const unsafeViewsRes = await client.query<{ relname: string; relkind: string }>(
          `SELECT c.relname, c.relkind::text AS relkind
           FROM pg_class c
           INNER JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname IN ('public', 'staging')
             AND (
               c.relkind = 'm'
               OR (
                 c.relkind = 'v'
                 AND NOT ('security_invoker=true' = ANY(COALESCE(c.reloptions, ARRAY[]::text[])))
               )
             )
             AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
        );
        expect(unsafeViewsRes.rows).toEqual([]);
      });

      // 5) Actual TRUNCATE attempt as connector role fails too.
      await expect(
        forTenant({ orgId: alice.orgId }, async (client) => {
          await client.query(`TRUNCATE TABLE public.order_items`);
        }),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  describe("OAuth 2.1, tool metadata, and live D1 RBAC", () => {
    it("rejects unauthenticated /mcp with 401 and RFC 9728 WWW-Authenticate header", async () => {
      const res = await SELF.fetch("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "tools/list" }),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
    });

    it("registers all 7 tools with accurate annotations and no orgId/userId inputs", async () => {
      const res = await callMcp(alice.accessToken, "tools/list", {}, "list-tools");
      expect(res.status).toBe(200);
      const tools = res.body.result.tools as Array<{
        name: string;
        inputSchema: { properties?: Record<string, unknown> };
        annotations?: Record<string, boolean>;
      }>;
      const byName = new Map(tools.map((t) => [t.name, t]));

      expect([...byName.keys()].sort()).toEqual([
        "answer_business_question",
        "compare_designs",
        "create_order",
        "describe_schema",
        "get_sales_summary",
        "list_company_members",
        "list_orders",
      ]);

      for (const tool of tools) {
        const props = Object.keys(tool.inputSchema?.properties ?? {});
        expect(props).not.toContain("orgId");
        expect(props).not.toContain("org_id");
        expect(props).not.toContain("userId");
        expect(props).not.toContain("user_id");
      }

      expect(byName.get("list_orders")?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("get_sales_summary")?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("create_order")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      });
    });

    it("enforces live D1 membership and role checks on list_company_members", async () => {
      const adminRes = await callTool(alice.accessToken, "list_company_members", {}, "members-1");
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.result.isError).not.toBe(true);
      expect(adminRes.body.result.structuredContent.total).toBe(1);

      // Demote Alice to regular member and confirm immediate 403 on next call.
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`)
        .bind(alice.userId)
        .run();
      try {
        const memberRes = await callTool(alice.accessToken, "list_company_members", {}, "members-2");
        expect(memberRes.status).toBe(200);
        expect(memberRes.body.result.isError).toBe(true);
        expect(memberRes.body.result.content[0].text).toContain("403 Forbidden");
      } finally {
        await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ?`)
          .bind(alice.userId)
          .run();
      }
    });
  });

  describe("Production MCP tools: list_orders, get_sales_summary, create_order & Step 05 tools", () => {
    it("pages deterministically through all orders with cursor pagination and supports filters", async () => {
      const seenOrderIds: string[] = [];
      let cursor: string | undefined;
      let pages = 0;

      while (true) {
        pages += 1;
        const res = await callTool(
          alice.accessToken,
          "list_orders",
          { limit: 12, ...(cursor ? { cursor } : {}) },
          `page-${pages}`,
        );
        expect(res.status).toBe(200);
        expect(res.body.result.isError).not.toBe(true);
        const data = res.body.result.structuredContent as {
          orders: Array<{ orderId: string; orderDate: string }>;
          hasMore: boolean;
          nextCursor: string | null;
        };
        for (const order of data.orders) {
          seenOrderIds.push(order.orderId);
        }
        if (!data.hasMore) {
          expect(data.nextCursor).toBeNull();
          break;
        }
        expect(data.nextCursor).toBeTruthy();
        cursor = data.nextCursor!;
        expect(pages).toBeLessThan(20);
      }

      // Every order visited exactly once with zero duplicates and zero Bob orders.
      expect(pages).toBeGreaterThan(2);
      expect(new Set(seenOrderIds).size).toBe(seenOrderIds.length);
      expect(seenOrderIds).not.toContain("ORD-BETA-1");

      // Filtered query: date range + customer + product.
      const filtered = await callTool(
        alice.accessToken,
        "list_orders",
        {
          dateFrom: "2025-01-01",
          dateTo: "2025-03-31",
          customerId: "CUST-001",
          productId: "SKU-101",
        },
        "list-filtered",
      );
      expect(filtered.status).toBe(200);
      expect(filtered.body.result.isError).not.toBe(true);
      const filteredOrders = filtered.body.result.structuredContent.orders as Array<{
        orderId: string;
        customerId: string;
        orderDate: string;
      }>;
      expect(filteredOrders.length).toBeGreaterThan(0);
      for (const order of filteredOrders) {
        expect(order.customerId).toBe("CUST-001");
        expect(order.orderDate >= "2025-01-01" && order.orderDate <= "2025-03-31").toBe(true);
      }

      // Invalid cursor returns a clear recoverable error.
      const badCursor = await callTool(
        alice.accessToken,
        "list_orders",
        { cursor: "not-a-valid-cursor!!!" },
        "bad-cursor",
      );
      expect(badCursor.status).toBe(200);
      expect(badCursor.body.result.isError).toBe(true);
      expect(badCursor.body.result.content[0].text).toContain("Invalid pagination cursor");
    });

    it("summarizes sales by month, product, and customer with bounded responses", async () => {
      for (const groupBy of ["month", "product", "customer"] as const) {
        const res = await callTool(
          alice.accessToken,
          "get_sales_summary",
          { groupBy, limit: 3 },
          `summary-${groupBy}`,
        );
        expect(res.status).toBe(200);
        expect(res.body.result.isError).not.toBe(true);
        const data = res.body.result.structuredContent as {
          groupBy: string;
          totals: { orderCount: number; unitsSold: number; totalRevenue: number };
          rowCount: number;
          truncated: boolean;
          rows: Record<string, unknown>[];
        };
        expect(data.groupBy).toBe(groupBy);
        expect(data.totals.orderCount).toBeGreaterThan(0);
        expect(data.totals.totalRevenue).toBeGreaterThan(0);
        expect(data.rowCount).toBeLessThanOrEqual(3);
        expect(data.truncated).toBe(true);
        expect(JSON.stringify(data.rows)).not.toContain("Beta Exclusive");
      }
    });

    it("creates an order atomically, snapshots catalog_price into unit_price, rolls back on failure, and returns identical not-found errors", async () => {
      // 1) Valid multi-line order creation
      const createRes = await callTool(
        alice.accessToken,
        "create_order",
        {
          customerId: "CUST-001",
          orderDate: "2026-12-12",
          status: "pending",
          items: [
            { productId: "SKU-101", quantity: 2 },
            { productId: "SKU-102", quantity: 3 },
          ],
        },
        "create-valid",
      );
      expect(createRes.status).toBe(200);
      expect(createRes.body.result.isError).not.toBe(true);
      const created = createRes.body.result.structuredContent as {
        orderId: string;
        orderDate: string;
        status: string;
        customerId: string;
        items: Array<{
          lineNumber: number;
          productId: string;
          quantity: number;
          unitPrice: number;
          lineTotal: number;
        }>;
        orderTotal: number;
      };
      expect(created.orderId).toMatch(/^ORD-2026-/);
      expect(created.customerId).toBe("CUST-001");
      expect(created.items).toHaveLength(2);
      // SKU-102's current catalog_price is $21.00 (copied into order_items.unit_price).
      const sku102 = created.items.find((i) => i.productId === "SKU-102");
      expect(sku102?.unitPrice).toBe(21);
      expect(created.orderTotal).toBe(
        Number(
          created.items.reduce((sum, line) => sum + line.lineTotal, 0).toFixed(2),
        ),
      );

      // Confirm new order appears at the top of list_orders (newest date).
      const page1 = await callTool(alice.accessToken, "list_orders", { limit: 1 }, "list-after-create");
      expect(page1.body.result.structuredContent.orders[0].orderId).toBe(created.orderId);

      // 2) Duplicate productId rejected with recoverable validation error.
      const dupRes = await callTool(
        alice.accessToken,
        "create_order",
        {
          customerId: "CUST-001",
          items: [
            { productId: "SKU-101", quantity: 1 },
            { productId: "SKU-101", quantity: 2 },
          ],
        },
        "create-dup",
      );
      expect(dupRes.body.result.isError).toBe(true);
      expect(dupRes.body.result.content[0].text).toContain("Duplicate productId");

      // 3) Atomic rollback: valid first SKU + missing second SKU inserts ZERO order rows.
      const beforeCount = await forTenant({ orgId: alice.orgId }, async (client) => {
        const r = await client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.orders WHERE org_id = $1`,
          [alice.orgId],
        );
        return r.rows[0].c;
      });
      const missingSkuRes = await callTool(
        alice.accessToken,
        "create_order",
        {
          customerId: "CUST-001",
          items: [
            { productId: "SKU-101", quantity: 1 },
            { productId: "SKU-DOES-NOT-EXIST", quantity: 1 },
          ],
        },
        "create-missing-sku",
      );
      expect(missingSkuRes.body.result.isError).toBe(true);
      expect(missingSkuRes.body.result.content[0].text).toBe(NOT_FOUND_PRODUCTS_MESSAGE);

      const afterCount = await forTenant({ orgId: alice.orgId }, async (client) => {
        const r = await client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.orders WHERE org_id = $1`,
          [alice.orgId],
        );
        return r.rows[0].c;
      });
      expect(afterCount).toBe(beforeCount);

      // 4) Lesson 19.10 identical "not found" errors: missing vs. another company's record.
      const [missingCustomerRes, otherTenantCustomerRes, otherTenantProductRes] = await Promise.all([
        callTool(
          alice.accessToken,
          "create_order",
          {
            customerId: "CUST-NONEXISTENT",
            items: [{ productId: "SKU-101", quantity: 1 }],
          },
          "not-found-cust-missing",
        ),
        callTool(
          alice.accessToken,
          "create_order",
          {
            customerId: "CUST-BETA-1", // exists in Bob's company!
            items: [{ productId: "SKU-101", quantity: 1 }],
          },
          "not-found-cust-other-tenant",
        ),
        callTool(
          alice.accessToken,
          "create_order",
          {
            customerId: "CUST-001",
            items: [{ productId: "SKU-BETA-1", quantity: 1 }], // exists in Bob's company!
          },
          "not-found-prod-other-tenant",
        ),
      ]);
      expect(missingCustomerRes.body.result.isError).toBe(true);
      expect(otherTenantCustomerRes.body.result.isError).toBe(true);
      expect(otherTenantCustomerRes.body.result.content[0].text).toBe(
        missingCustomerRes.body.result.content[0].text,
      );
      expect(otherTenantCustomerRes.body.result.content[0].text).toBe(NOT_FOUND_CUSTOMER_MESSAGE);

      expect(otherTenantProductRes.body.result.isError).toBe(true);
      expect(otherTenantProductRes.body.result.content[0].text).toBe(
        missingSkuRes.body.result.content[0].text,
      );
      expect(otherTenantProductRes.body.result.content[0].text).toBe(NOT_FOUND_PRODUCTS_MESSAGE);
    });

    it("keeps Step 05 tools working through Hyperdrive and forTenant", async () => {
      const schemaRes = await callTool(
        alice.accessToken,
        "describe_schema",
        { includeStaging: true },
        "schema-1",
      );
      expect(schemaRes.body.result.isError).not.toBe(true);
      expect(schemaRes.body.result.structuredContent.tables.length).toBeGreaterThanOrEqual(9);

      const qRes = await callTool(
        alice.accessToken,
        "answer_business_question",
        { question: "monthly_revenue" },
        "q-1",
      );
      expect(qRes.body.result.isError).not.toBe(true);
      expect(qRes.body.result.structuredContent.rowCount).toBeGreaterThan(0);

      const cmpRes = await callTool(
        alice.accessToken,
        "compare_designs",
        { comparison: "customer_cities" },
        "cmp-1",
      );
      expect(cmpRes.body.result.isError).not.toBe(true);
      expect(cmpRes.body.result.structuredContent.hasData).toBe(true);
    });
  });

  describe("Data Matrix & Tenant Isolation (Book Lessons 19.8, 19.9, 19.12)", () => {
    it("fails closed on every business table when queried outside forTenant (no app.tenant_id set)", async () => {
      // Simulate planted bug #2: querying directly over HYPERDRIVE without calling set_config.
      await withDirectClient(getHyperdriveClientConfig(), async (client) => {
        for (const table of BUSINESS_TABLES_FOR_MATRIX) {
          const res = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${table}`);
          expect(res.rows[0].c, `Unscoped SELECT on ${table} must return 0 rows`).toBe(0);
        }

        // Unscoped INSERT must be rejected by RLS WITH CHECK (42501).
        await expect(
          client.query(
            `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
             VALUES ($1, 'CAT-UNSCOPED', 'Unscoped', 0.0500)`,
            [bob.orgId],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      });
    });

    it("clears app.tenant_id on COMMIT so a reused pooled connection never leaks tenants", async () => {
      await withDirectClient(getHyperdriveClientConfig(), async (client) => {
        // Tx 1: Alice
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [alice.orgId]);
        const aliceRes = await client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.customers`,
        );
        await client.query("COMMIT");
        expect(aliceRes.rows[0].c).toBeGreaterThan(0);

        // Tx 2 (same physical connection, no set_config): MUST see 0 rows!
        await client.query("BEGIN");
        const unsetRes = await client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.customers`,
        );
        await client.query("COMMIT");
        expect(unsetRes.rows[0].c).toBe(0);

        // Tx 3 (same physical connection, Bob): MUST see only Bob's 1 customer.
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [bob.orgId]);
        const bobRes = await client.query<{ customer_id: string }>(
          `SELECT customer_id FROM public.customers`,
        );
        await client.query("COMMIT");
        expect(bobRes.rows.map((r) => r.customer_id)).toEqual(["CUST-BETA-1"]);
      });
    });

    it("data matrix: Company A cannot SELECT, UPDATE, DELETE, or INSERT Company B's rows in any business table", async () => {
      await forTenant({ orgId: alice.orgId }, async (client) => {
        // 1) SELECT across every business table returns 0 rows for Bob.
        for (const table of BUSINESS_TABLES_FOR_MATRIX) {
          const res = await client.query<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM ${table} WHERE org_id = $1`,
            [bob.orgId],
          );
          expect(res.rows[0].c, `Alice saw Bob rows in ${table}`).toBe(0);

          const leakedRes = await client.query<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM ${table} WHERE org_id <> $1`,
            [alice.orgId],
          );
          expect(leakedRes.rows[0].c, `Alice saw non-Alice rows in ${table}`).toBe(0);
        }

        // 2) UPDATE and DELETE targeting Bob's rows affect 0 rows on every writable business table.
        const updCust = await client.query(
          `UPDATE public.customers SET city = 'Hacked' WHERE org_id = $1`,
          [bob.orgId],
        );
        expect(updCust.rowCount).toBe(0);

        const updOrders = await client.query(
          `UPDATE public.orders SET status = 'cancelled' WHERE org_id = $1`,
          [bob.orgId],
        );
        expect(updOrders.rowCount).toBe(0);

        const delItems = await client.query(
          `DELETE FROM public.order_items WHERE org_id = $1`,
          [bob.orgId],
        );
        expect(delItems.rowCount).toBe(0);

        const delOrders = await client.query(
          `DELETE FROM public.orders WHERE org_id = $1`,
          [bob.orgId],
        );
        expect(delOrders.rowCount).toBe(0);

        const delProducts = await client.query(
          `DELETE FROM public.products WHERE org_id = $1`,
          [bob.orgId],
        );
        expect(delProducts.rowCount).toBe(0);

        const delCategories = await client.query(
          `DELETE FROM public.categories WHERE org_id = $1`,
          [bob.orgId],
        );
        expect(delCategories.rowCount).toBe(0);

        const delCustomers = await client.query(
          `DELETE FROM public.customers WHERE org_id = $1`,
          [bob.orgId],
        );
        expect(delCustomers.rowCount).toBe(0);

        // 3) INSERT with Bob's org_id MUST be rejected by WITH CHECK (42501) on every writable table.
        //    (Using SAVEPOINTs so each rejected INSERT does not abort the outer test transaction.)
        const crossTenantInserts: Array<{ label: string; sql: string; params: unknown[] }> = [
          {
            label: "public.customers",
            sql: `INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'CUST-X', 'X', 'x@x.example', 'NYC')`,
            params: [bob.orgId],
          },
          {
            label: "public.categories",
            sql: `INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, 'CAT-X', 'X', 0.05)`,
            params: [bob.orgId],
          },
          {
            label: "public.products",
            sql: `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price) VALUES ($1, 'SKU-X', 'CAT-BETA', 'X', 10.00)`,
            params: [bob.orgId],
          },
          {
            label: "public.orders",
            sql: `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-X', 'CUST-BETA-1', '2026-01-01', 'pending')`,
            params: [bob.orgId],
          },
          {
            label: "public.order_items",
            sql: `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ($1, 'ORD-BETA-1', 99, 'SKU-BETA-1', 1, 10.00)`,
            params: [bob.orgId],
          },
        ];

        for (const attempt of crossTenantInserts) {
          await client.query("SAVEPOINT sp_rls");
          let errorCode: string | undefined;
          try {
            await client.query(attempt.sql, attempt.params);
          } catch (err) {
            errorCode =
              typeof err === "object" && err !== null && "code" in err
                ? String((err as { code: unknown }).code)
                : undefined;
          }
          await client.query("ROLLBACK TO SAVEPOINT sp_rls");
          expect(
            errorCode,
            `Cross-tenant INSERT into ${attempt.label} must fail with RLS 42501`,
          ).toBe("42501");
        }
      });
    });

    it("data matrix: every MCP tool isolates Alice and Bob completely", async () => {
      const bobMarkers = ["Beta Exclusive", "CUST-BETA-1", "SKU-BETA-1", "ORD-BETA-1", "Miami"];

      const aliceToolCalls = [
        callTool(alice.accessToken, "list_orders", { limit: 25 }, "m-list"),
        callTool(alice.accessToken, "get_sales_summary", { groupBy: "customer", limit: 25 }, "m-sum-c"),
        callTool(alice.accessToken, "get_sales_summary", { groupBy: "product", limit: 25 }, "m-sum-p"),
        callTool(alice.accessToken, "describe_schema", { includeStaging: true }, "m-schema"),
        callTool(alice.accessToken, "compare_designs", { comparison: "all" }, "m-cmp"),
        ...BUSINESS_QUESTIONS.map((q) =>
          callTool(alice.accessToken, "answer_business_question", { question: q, limit: 25 }, `m-q-${q}`),
        ),
      ];

      const aliceResults = await Promise.all(aliceToolCalls);
      for (const res of aliceResults) {
        expect(res.status).toBe(200);
        expect(res.body.result.isError).not.toBe(true);
        const serialized = JSON.stringify(res.body.result);
        for (const marker of bobMarkers) {
          expect(serialized).not.toContain(marker);
        }
      }

      // Bob sees ONLY Bob's single order and never Alice's Northwind Grocers data.
      const bobOrders = await callTool(bob.accessToken, "list_orders", { limit: 25 }, "m-bob-orders");
      expect(bobOrders.status).toBe(200);
      expect(bobOrders.body.result.structuredContent.orders).toHaveLength(1);
      expect(bobOrders.body.result.structuredContent.orders[0].orderId).toBe("ORD-BETA-1");
      expect(JSON.stringify(bobOrders.body.result)).not.toContain("Northwind");
    });

    it("live query-level check: every business SQL query filters out Bob even when executed by a role bypassing RLS", async () => {
      // Check if the owner role has BYPASSRLS (true on Neon via neon_superuser, or superuser on local Postgres).
      await withDirectClient(env.TEST_OWNER_DATABASE_URL, async (client) => {
        const bypassCheck = await client.query<{ bypass: boolean }>(
          `SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`,
        );
        const canBypass = bypassCheck.rows[0]?.bypass === true;

        // If current_user bypasses RLS, run all tool queries WITHOUT setting app.tenant_id.
        // Every query MUST still exclude Bob purely via its own WHERE org_id = $1 clause!
        if (canBypass) {
          const queriesToRun: Array<{ name: string; sql: string; params: unknown[] }> = [
            {
              name: "list_orders",
              sql: LIST_ORDERS_SQL,
              params: [alice.orgId, null, null, null, null, null, null, null, 25],
            },
            {
              name: "sales_summary_totals",
              sql: SALES_SUMMARY_TOTALS_SQL,
              params: [alice.orgId, null, null, ["completed", "shipped"]],
            },
            {
              name: "sales_summary_month",
              sql: SALES_SUMMARY_SQL.month,
              params: [alice.orgId, null, null, ["completed", "shipped"], 25],
            },
            {
              name: "sales_summary_product",
              sql: SALES_SUMMARY_SQL.product,
              params: [alice.orgId, null, null, ["completed", "shipped"], 25],
            },
            {
              name: "sales_summary_customer",
              sql: SALES_SUMMARY_SQL.customer,
              params: [alice.orgId, null, null, ["completed", "shipped"], 25],
            },
            {
              name: "create_order_lookup_customer",
              sql: CREATE_ORDER_LOOKUP_CUSTOMER_SQL,
              params: [alice.orgId, "CUST-BETA-1"],
            },
            {
              name: "create_order_lookup_products",
              sql: CREATE_ORDER_LOOKUP_PRODUCTS_SQL,
              params: [alice.orgId, ["SKU-BETA-1"]],
            },
            {
              name: "describe_schema_counts",
              sql: DESCRIBE_SCHEMA_COUNTS_SQL,
              params: [alice.orgId],
            },
            ...Object.entries(QUESTION_SPECS).map(([key, spec]) => ({
              name: `question_${key}`,
              sql: spec.sql,
              params: spec.usesLimit ? [alice.orgId, 25] : [alice.orgId],
            })),
            ...Object.entries(COMPARE_DESIGNS_SQL).map(([key, sql]) => ({
              name: `compare_${key}`,
              sql,
              params: [alice.orgId],
            })),
          ];

          const results = await Promise.all(
            queriesToRun.map(async (q) => ({ name: q.name, res: await client.query(q.sql, q.params) })),
          );
          for (const { name, res } of results) {
            const serialized = JSON.stringify(res.rows);
            expect(serialized, `Query ${name} leaked Bob's data without RLS`).not.toContain(
              "Beta Exclusive",
            );
            expect(serialized, `Query ${name} leaked CUST-BETA-1 without RLS`).not.toContain(
              "CUST-BETA-1",
            );
            expect(serialized, `Query ${name} leaked SKU-BETA-1 without RLS`).not.toContain(
              "SKU-BETA-1",
            );
            expect(serialized, `Query ${name} leaked ORD-BETA-1 without RLS`).not.toContain(
              "ORD-BETA-1",
            );
          }

          // Proof of why this check catches planted bug #3 while the RLS data matrix cannot:
          // A query missing `WHERE org_id = $1` leaks Bob's rows when RLS is bypassed...
          const buggyBypass = await client.query<{ org_id: string; customer_id: string }>(
            `SELECT org_id, customer_id FROM public.customers WHERE customer_id = 'CUST-BETA-1'`,
          );
          expect(buggyBypass.rows.some((r) => r.org_id === bob.orgId)).toBe(true);

          // ...whereas the exact same buggy query inside forTenant (with RLS active) returns 0 rows!
          const buggyUnderRls = await forTenant({ orgId: alice.orgId }, async (rlsClient) => {
            const r = await rlsClient.query<{ org_id: string; customer_id: string }>(
              `SELECT org_id, customer_id FROM public.customers WHERE customer_id = 'CUST-BETA-1'`,
            );
            return r.rows;
          });
          expect(buggyUnderRls).toHaveLength(0);
        }
      });
    });
  });
});

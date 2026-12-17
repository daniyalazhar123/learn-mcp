import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { z } from "zod";
import {
  embedText,
  embedTexts,
  formatPgVector,
  MAX_POLICY_PASSAGES_PER_DOCUMENT,
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_SIMILARITY_THRESHOLD,
  slugifyDocumentTitle,
  splitPolicyPassages,
  type AiRunBinding,
} from "./embeddings";

// ============================================================================
// 1. Tenant Module: Context, Helpers, Envelope, and Tier-Agnostic Router
// ============================================================================

export type IsolationTier = "shared" | "enterprise";
export type TenantDatabaseBinding = "HYPERDRIVE_SHARED" | "HYPERDRIVE_ENTERPRISE";

// Resolved ONCE per /mcp request from the verified OAuth JWT (org_id, sub) plus
// a live D1 lookup against "member", "organization", "user", and "tenants".
// No tool, resource, or prompt may ever accept org_id or user_id as input.
export interface TenantContext {
  orgId: string;
  orgName: string;
  userId: string;
  email: string;
  userName: string;
  role: string;
  tier: IsolationTier;
  databaseBinding: TenantDatabaseBinding;
  requestId: string;
}

// Carried on every future queue message, Workflow param, task, and event
// (Steps 12-15) so async handlers re-check tenant membership/role before acting.
export const tenantEnvelopeSchema = z
  .object({
    orgId: z.string().trim().min(1),
    userId: z.string().trim().min(1),
    requestId: z.string().trim().min(1),
  })
  .strict();

export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeTenantSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..") || !SAFE_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Invalid tenant key segment for ${label}.`);
  }
  return trimmed;
}

// Builds a company-scoped KV or cache key: org:<orgId>:<part1>:<part2>...
// Every non-SQL key in this server and all later steps MUST go through this helper.
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  const orgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key part.");
  }
  const safeParts = parts.map((part, index) => assertSafeTenantSegment(part, `part[${index}]`));
  return `org:${orgId}:${safeParts.join(":")}`;
}

// Builds a deterministic company-scoped Durable Object name for Step 11+:
// - "user" scope (default): org:<orgId>:user:<userId>
// - "company" scope:        org:<orgId>
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
): string {
  const orgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  if (scope === "company") {
    return `org:${orgId}`;
  }
  const userId = assertSafeTenantSegment(ctx.userId, "userId");
  return `org:${orgId}:user:${userId}`;
}

export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
): TenantEnvelope {
  return tenantEnvelopeSchema.parse({
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
  });
}

export function parseTenantEnvelope(raw: unknown): TenantEnvelope {
  return tenantEnvelopeSchema.parse(raw);
}

export function isCompanyAdmin(role: string): boolean {
  return role
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .some((part) => part === "admin" || part === "owner");
}

// Minimal SQL client contract satisfied by node-postgres Client.
export interface SqlQueryResult<R extends Record<string, unknown> = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

export interface SqlClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<SqlQueryResult<R>>;
}

export interface ManagedSqlClient extends SqlClient {
  end(): Promise<void>;
}

export type SqlDriverFactory = (
  connectionString: string,
  bindingName: TenantDatabaseBinding,
) => Promise<ManagedSqlClient>;

interface TenantWorkerEnv {
  AUTH_DB: D1Database;
  SETTINGS_KV: KVNamespace;
  HYPERDRIVE_SHARED: Hyperdrive;
  HYPERDRIVE_ENTERPRISE: Hyperdrive;
  AI?: AiRunBinding;
  USE_TEST_EMBEDDER?: string;
  BETTER_AUTH_URL?: string;
}

function getWorkerEnv(): TenantWorkerEnv {
  return env as unknown as TenantWorkerEnv;
}

// Default production driver: opens a short-lived node-postgres Client through
// the Hyperdrive connection string and attaches an 'error' listener so dropped
// sockets never crash the Worker with an unhandled error event.
async function defaultPgDriver(connectionString: string): Promise<ManagedSqlClient> {
  const client = new Client({ connectionString });
  let ending = false;
  client.on("error", (err) => {
    if (ending) return;
    console.error("Postgres client error:", err.message);
  });
  await client.connect();
  return {
    query: <R extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ) => client.query<R>(text, values),
    end: async () => {
      ending = true;
      await client.end().catch(() => {});
    },
  };
}

let activeSqlDriver: SqlDriverFactory = defaultPgDriver;

// Allows offline Workers-runtime tests to plug in an RLS-enforcing test driver
// when external Neon connection strings are not yet configured in .dev.vars.
// Production always uses defaultPgDriver over Cloudflare Hyperdrive.
export function setSqlDriverForTesting(driver: SqlDriverFactory | null): void {
  activeSqlDriver = driver ?? defaultPgDriver;
}

// Tenant router: resolves the verified TenantContext to the exact Hyperdrive
// binding for its isolation tier. Never falls back from enterprise to shared.
export function resolveTenantHyperdrive(
  ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  workerEnv: TenantWorkerEnv = getWorkerEnv(),
): { bindingName: TenantDatabaseBinding; connectionString: string } {
  if (ctx.tier === "shared") {
    if (ctx.databaseBinding !== "HYPERDRIVE_SHARED") {
      throw new Error(`Tenant ${ctx.orgId} has mismatched shared binding "${ctx.databaseBinding}".`);
    }
    const binding = workerEnv.HYPERDRIVE_SHARED;
    if (!binding?.connectionString) {
      throw new Error("HYPERDRIVE_SHARED binding is not configured.");
    }
    return { bindingName: "HYPERDRIVE_SHARED", connectionString: binding.connectionString };
  }

  if (ctx.tier === "enterprise") {
    if (ctx.databaseBinding !== "HYPERDRIVE_ENTERPRISE") {
      throw new Error(`Enterprise tenant ${ctx.orgId} requires a dedicated database binding.`);
    }
    const binding = workerEnv.HYPERDRIVE_ENTERPRISE;
    if (!binding?.connectionString) {
      throw new Error("HYPERDRIVE_ENTERPRISE binding is not configured.");
    }
    return { bindingName: "HYPERDRIVE_ENTERPRISE", connectionString: binding.connectionString };
  }

  throw new Error(`Unsupported isolation tier for tenant ${ctx.orgId}.`);
}

// Opens a direct Hyperdrive connection without setting app.tenant_id.
// Used ONLY by tests (e.g., verifying fail-closed RLS and rolbypassrls = false).
export async function withHyperdriveClient<T>(
  bindingName: TenantDatabaseBinding,
  fn: (client: SqlClient) => Promise<T>,
): Promise<T> {
  const workerEnv = getWorkerEnv();
  const binding =
    bindingName === "HYPERDRIVE_ENTERPRISE"
      ? workerEnv.HYPERDRIVE_ENTERPRISE
      : workerEnv.HYPERDRIVE_SHARED;
  if (!binding?.connectionString) {
    throw new Error(`${bindingName} binding is not configured.`);
  }
  const client = await activeSqlDriver(binding.connectionString, bindingName);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// Single gateway for ALL business-data SQL access.
// 1. Routes to the company's Hyperdrive binding (shared or dedicated enterprise).
// 2. Opens a transaction and sets app.tenant_id locally (`is_local = true`) from
//    the verified TenantContext so pooled connections can never leak tenant state.
// 3. Commits on success or rolls back on error, always closing the client.
// Tools call forTenant(ctx, ...) and NEVER know which tier or database they use.
export async function forTenant<T>(
  ctx: TenantContext,
  fn: (client: SqlClient) => Promise<T>,
): Promise<T> {
  const { bindingName, connectionString } = resolveTenantHyperdrive(ctx);
  const client = await activeSqlDriver(connectionString, bindingName);
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

// ============================================================================
// 2. Schemas, Constants, and Shared Helpers
// ============================================================================

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_summary",
  "price_change_impact",
  "average_order_value",
  "customers_without_completed_orders",
  "products_never_ordered",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const COMPARISON_MODES = [
  "customer_cities",
  "product_revenue",
  "catalog_price_drift",
  "deleted_order_impact",
  "all",
] as const;

export type ComparisonMode = (typeof COMPARISON_MODES)[number];

export const ORDER_STATUSES = ["completed", "shipped", "pending", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

const ORDER_NOT_FOUND_MESSAGE = "Order not found.";
const MEMBER_NOT_FOUND_MESSAGE = "Member not found in this company.";

const companyMemberSchema = z.object({
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

const schemaColumnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
});

const schemaConstraintSchema = z.object({
  name: z.string(),
  type: z.enum(["PRIMARY KEY", "FOREIGN KEY", "UNIQUE", "CHECK"]),
  definition: z.string(),
});

const schemaTableSchema = z.object({
  schema: z.string(),
  table: z.string(),
  columns: z.array(schemaColumnSchema),
  constraints: z.array(schemaConstraintSchema),
  companyRowCount: z.number().int().nullable(),
});

const companySettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesThreshold: z.number().min(0),
  updatedAt: z.string(),
});

export type CompanySettings = z.infer<typeof companySettingsSchema>;

const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 1000,
  updatedAt: "1970-01-01T00:00:00.000Z",
};

const orderLineSchema = z.object({
  lineNumber: z.number().int(),
  productId: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPrice: z.number(),
  lineTotal: z.number(),
});

const orderSummarySchema = z.object({
  orderId: z.string(),
  orderDate: z.string(),
  status: z.enum(ORDER_STATUSES),
  customerId: z.string(),
  customerName: z.string(),
  customerCity: z.string(),
  lineCount: z.number().int(),
  totalUnits: z.number().int(),
  orderTotal: z.number(),
});

const orderDetailSchema = orderSummarySchema.extend({
  customerEmail: z.string(),
  items: z.array(orderLineSchema),
});

type OrderDetail = z.infer<typeof orderDetailSchema>;
type SchemaTable = z.infer<typeof schemaTableSchema>;
type CompanyMember = z.infer<typeof companyMemberSchema>;

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
}

interface CompanyMembershipRow {
  orgId: string;
  orgName: string;
  role: string;
  tier: string | null;
}

function formatIsoTimestamp(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function formatDateOnly(value: string | Date): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function encodeCursor(orderDate: string, orderId: string): string {
  const json = JSON.stringify({ d: orderDate, i: orderId });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { orderDate: string; orderId: string } | null {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (cursor.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as { d?: unknown; i?: unknown };
    if (
      typeof parsed.d === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.d) &&
      typeof parsed.i === "string" &&
      parsed.i.length > 0 &&
      parsed.i.length <= 80
    ) {
      return { orderDate: parsed.d, orderId: parsed.i };
    }
    return null;
  } catch {
    return null;
  }
}

function emptyOrgHint(ctx: TenantContext): string {
  return (
    `No sales rows were found for company "${ctx.orgName}". ` +
    `Run \`npm run db:seed -- ${ctx.orgId}\` to copy the Stockroom demo sales dataset into your company.`
  );
}

function formatRowsAsLines(rows: Record<string, unknown>[]): string {
  return rows
    .map((row) =>
      Object.entries(row)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v ?? "null")}`)
        .join(" | "),
    )
    .map((line) => `- ${line}`)
    .join("\n");
}

function mapConstraintType(contype: string): "PRIMARY KEY" | "FOREIGN KEY" | "UNIQUE" | "CHECK" | null {
  switch (contype) {
    case "p":
      return "PRIMARY KEY";
    case "f":
      return "FOREIGN KEY";
    case "u":
      return "UNIQUE";
    case "c":
      return "CHECK";
    default:
      return null;
  }
}

function getServerOrigin(): string {
  const raw = getWorkerEnv().BETTER_AUTH_URL?.trim();
  if (!raw) return "https://example.com";
  try {
    return new URL(raw).origin;
  } catch {
    return "https://example.com";
  }
}

// Reads per-company settings from Workers KV under tenantKey(ctx, "settings"),
// falling back to Neon (with RLS via forTenant) on cache miss and backfilling KV.
export async function readCompanySettings(
  ctx: TenantContext,
): Promise<{ settings: CompanySettings; source: "kv_cache" | "database" | "default"; cacheKey: string }> {
  const kv = getWorkerEnv().SETTINGS_KV;
  const cacheKey = tenantKey(ctx, "settings");

  const cached = await kv.get(cacheKey, "json");
  const parsedCache = companySettingsSchema.safeParse(cached);
  if (parsedCache.success) {
    return { settings: parsedCache.data, source: "kv_cache", cacheKey };
  }

  const dbRow = await forTenant(ctx, async (client) => {
    const res = await client.query<{
      currency: string;
      fiscal_year_start_month: number;
      sales_threshold: string | number;
      updated_at: string | Date;
    }>(
      `SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, updated_at
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    );
    return res.rows[0] ?? null;
  });

  if (!dbRow) {
    return { settings: { ...DEFAULT_COMPANY_SETTINGS }, source: "default", cacheKey };
  }

  const settings: CompanySettings = {
    currency: dbRow.currency,
    fiscalYearStartMonth: Number(dbRow.fiscal_year_start_month),
    salesThreshold: Number(dbRow.sales_threshold),
    updatedAt: formatIsoTimestamp(dbRow.updated_at),
  };

  await kv.put(cacheKey, JSON.stringify(settings), { expirationTtl: 60 });
  return { settings, source: "database", cacheKey };
}

// Writes per-company settings to Neon under forTenant and clears the company's KV cache entry.
export async function writeCompanySettings(
  ctx: TenantContext,
  input: { currency: string; fiscalYearStartMonth: number; salesThreshold: number },
): Promise<{ settings: CompanySettings; cacheKey: string }> {
  const kv = getWorkerEnv().SETTINGS_KV;
  const cacheKey = tenantKey(ctx, "settings");

  const saved = await forTenant(ctx, async (client) => {
    const res = await client.query<{
      currency: string;
      fiscal_year_start_month: number;
      sales_threshold: string | number;
      updated_at: string | Date;
    }>(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = now()
       RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, updated_at`,
      [ctx.orgId, input.currency, input.fiscalYearStartMonth, input.salesThreshold],
    );
    const row = res.rows[0];
    return {
      currency: row.currency,
      fiscalYearStartMonth: Number(row.fiscal_year_start_month),
      salesThreshold: Number(row.sales_threshold),
      updatedAt: formatIsoTimestamp(row.updated_at),
    };
  });

  // Invalidate cache so subsequent reads fetch the freshly persisted values.
  await kv.delete(cacheKey);
  return { settings: saved, cacheKey };
}

// Fetches one order and its items strictly for ctx.orgId.
// Returns null whether the order doesn't exist OR belongs to another company.
async function fetchOrderDetail(ctx: TenantContext, orderId: string): Promise<OrderDetail | null> {
  return forTenant(ctx, async (client) => {
    const headerRes = await client.query<{
      order_id: string;
      order_date: string | Date;
      status: OrderStatus;
      customer_id: string;
      customer_name: string;
      customer_email: string;
      customer_city: string;
    }>(
      `SELECT
         o.order_id,
         o.order_date,
         o.status,
         cu.customer_id,
         cu.name AS customer_name,
         cu.email AS customer_email,
         cu.city AS customer_city
       FROM public.orders o
       INNER JOIN public.customers cu
         ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND o.order_id = $2
       LIMIT 1`,
      [ctx.orgId, orderId],
    );

    const header = headerRes.rows[0];
    if (!header) return null;

    const itemsRes = await client.query<{
      line_number: number;
      product_id: string;
      product_name: string;
      quantity: number;
      unit_price: number;
      line_total: number;
    }>(
      `SELECT
         oi.line_number,
         oi.product_id,
         p.name AS product_name,
         oi.quantity::int AS quantity,
         oi.unit_price::float8 AS unit_price,
         ROUND(oi.quantity * oi.unit_price, 2)::float8 AS line_total
       FROM public.order_items oi
       INNER JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1 AND oi.order_id = $2
       ORDER BY oi.line_number ASC`,
      [ctx.orgId, orderId],
    );

    const items = itemsRes.rows.map((item) => ({
      lineNumber: Number(item.line_number),
      productId: item.product_id,
      productName: item.product_name,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unit_price),
      lineTotal: Number(item.line_total),
    }));

    const totalUnits = items.reduce((sum, i) => sum + i.quantity, 0);
    const orderTotal = Math.round(items.reduce((sum, i) => sum + i.lineTotal, 0) * 100) / 100;

    return {
      orderId: header.order_id,
      orderDate: formatDateOnly(header.order_date),
      status: header.status,
      customerId: header.customer_id,
      customerName: header.customer_name,
      customerEmail: header.customer_email,
      customerCity: header.customer_city,
      lineCount: items.length,
      totalUnits,
      orderTotal,
      items,
    };
  });
}

// ============================================================================
// 3. Fixed Parameterized Business Questions (Step 05)
// ============================================================================

interface QuestionSpec {
  title: string;
  sql: string;
  usesLimit: boolean;
  note: string;
}

const QUESTION_SPECS: Record<BusinessQuestion, QuestionSpec> = {
  monthly_revenue: {
    title: "Monthly revenue (completed and shipped orders)",
    usesLimit: false,
    note: "Computed from order_items.unit_price (historical sale price) for completed and shipped orders.",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.status IN ('completed', 'shipped')
      GROUP BY date_trunc('month', o.order_date)
      ORDER BY month ASC
    `,
  },
  top_products: {
    title: "Top products by revenue (completed and shipped orders)",
    usesLimit: true,
    note: "Grouped by canonical product_id and products.name so renamed SKUs are never split.",
    sql: `
      SELECT
        p.product_id,
        p.name AS product_name,
        c.name AS category_name,
        p.catalog_price::float8 AS current_catalog_price,
        SUM(oi.quantity)::int AS units_sold,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.products p
      INNER JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      INNER JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      INNER JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE p.org_id = $1
        AND o.status IN ('completed', 'shipped')
      GROUP BY p.product_id, p.name, c.name, p.catalog_price
      ORDER BY revenue DESC, p.product_id ASC
      LIMIT $2
    `,
  },
  best_customers: {
    title: "Best customers by total spend (completed and shipped orders)",
    usesLimit: true,
    note: "Each customer has one authoritative city in public.customers.",
    sql: `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.email,
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS units_purchased,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
      FROM public.customers cu
      INNER JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
        AND o.status IN ('completed', 'shipped')
      GROUP BY cu.customer_id, cu.name, cu.email, cu.city
      ORDER BY total_spend DESC, cu.customer_id ASC
      LIMIT $2
    `,
  },
  revenue_by_category: {
    title: "Revenue and estimated tax by category (completed and shipped orders)",
    usesLimit: false,
    note: "Category tax_rate is stored once in public.categories (3NF).",
    sql: `
      SELECT
        c.category_id,
        c.name AS category_name,
        c.tax_rate::float8 AS tax_rate,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue,
        ROUND(SUM(oi.quantity * oi.unit_price * c.tax_rate), 2)::float8 AS estimated_tax
      FROM public.categories c
      INNER JOIN public.products p
        ON p.org_id = c.org_id AND p.category_id = c.category_id
      INNER JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      INNER JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE c.org_id = $1
        AND o.status IN ('completed', 'shipped')
      GROUP BY c.category_id, c.name, c.tax_rate
      ORDER BY revenue DESC, c.category_id ASC
    `,
  },
  revenue_by_city: {
    title: "Revenue by customer city (completed and shipped orders)",
    usesLimit: true,
    note: "Uses each customer's single authoritative city from public.customers.",
    sql: `
      SELECT
        cu.city,
        COUNT(DISTINCT cu.customer_id)::int AS customer_count,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.customers cu
      INNER JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
        AND o.status IN ('completed', 'shipped')
      GROUP BY cu.city
      ORDER BY revenue DESC, cu.city ASC
      LIMIT $2
    `,
  },
  order_status_summary: {
    title: "Order count and gross value by order status",
    usesLimit: false,
    note: "Includes completed, shipped, pending, and cancelled orders.",
    sql: `
      SELECT
        o.status,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        COUNT(oi.line_number)::int AS line_count,
        SUM(oi.quantity)::int AS total_units,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS gross_value
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.status
      ORDER BY gross_value DESC, o.status ASC
    `,
  },
  price_change_impact: {
    title: "Historical sale price vs. current catalog price",
    usesLimit: false,
    note: "Shows why order_items.unit_price is kept as a copy on purpose: historical revenue stays accurate after catalog_price changes.",
    sql: `
      SELECT
        p.product_id,
        p.name AS product_name,
        p.catalog_price::float8 AS current_catalog_price,
        MIN(oi.unit_price)::float8 AS min_historical_unit_price,
        MAX(oi.unit_price)::float8 AS max_historical_unit_price,
        SUM(oi.quantity)::int AS total_units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS actual_historical_revenue,
        ROUND(SUM(oi.quantity * p.catalog_price), 2)::float8 AS overstated_if_using_catalog_price,
        ROUND(SUM(oi.quantity * (p.catalog_price - oi.unit_price)), 2)::float8 AS revenue_difference
      FROM public.products p
      INNER JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      INNER JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE p.org_id = $1
        AND o.status IN ('completed', 'shipped')
      GROUP BY p.product_id, p.name, p.catalog_price
      HAVING MIN(oi.unit_price) <> p.catalog_price OR MAX(oi.unit_price) <> p.catalog_price
      ORDER BY ABS(SUM(oi.quantity * (p.catalog_price - oi.unit_price))) DESC, p.product_id ASC
    `,
  },
  average_order_value: {
    title: "Average, minimum, and maximum order value (completed and shipped orders)",
    usesLimit: false,
    note: "Aggregated per order first, then summarized across all completed and shipped orders.",
    sql: `
      WITH order_totals AS (
        SELECT
          o.order_id,
          COUNT(oi.line_number)::int AS line_count,
          SUM(oi.quantity)::int AS units_in_order,
          SUM(oi.quantity * oi.unit_price) AS order_total
        FROM public.orders o
        INNER JOIN public.order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1
          AND o.status IN ('completed', 'shipped')
        GROUP BY o.order_id
      )
      SELECT
        COUNT(*)::int AS order_count,
        ROUND(COALESCE(SUM(order_total), 0), 2)::float8 AS total_revenue,
        ROUND(COALESCE(AVG(order_total), 0), 2)::float8 AS average_order_value,
        ROUND(COALESCE(MIN(order_total), 0), 2)::float8 AS min_order_value,
        ROUND(COALESCE(MAX(order_total), 0), 2)::float8 AS max_order_value,
        ROUND(COALESCE(AVG(line_count), 0), 2)::float8 AS avg_lines_per_order
      FROM order_totals
    `,
  },
  customers_without_completed_orders: {
    title: "Customers without completed or shipped orders",
    usesLimit: true,
    note: "In 3NF, customers exist independently of completed orders (solving the delete anomaly).",
    sql: `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.email,
        cu.city,
        COUNT(o.order_id)::int AS total_orders,
        COUNT(o.order_id) FILTER (WHERE o.status = 'cancelled')::int AS cancelled_orders,
        COUNT(o.order_id) FILTER (WHERE o.status = 'pending')::int AS pending_orders
      FROM public.customers cu
      LEFT JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.email, cu.city
      HAVING COUNT(o.order_id) FILTER (WHERE o.status IN ('completed', 'shipped')) = 0
      ORDER BY cu.customer_id ASC
      LIMIT $2
    `,
  },
  products_never_ordered: {
    title: "Catalog products with zero orders",
    usesLimit: true,
    note: "In 3NF, new categories and products can be added before any order exists (solving the insert anomaly).",
    sql: `
      SELECT
        p.product_id,
        p.name AS product_name,
        c.name AS category_name,
        p.catalog_price::float8 AS catalog_price
      FROM public.products p
      INNER JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1
        AND oi.product_id IS NULL
      ORDER BY p.product_id ASC
      LIMIT $2
    `,
  },
};

// ============================================================================
// 4. MCP Server Factory (Tools, Resources, and Prompts scoped by TenantContext)
// ============================================================================

export function buildServer(ctx: TenantContext): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-08", version: "0.1.0" });

  // --------------------------------------------------------------------------
  // Sales Data Tools (Steps 05 + 06, routed through tier-agnostic forTenant)
  // --------------------------------------------------------------------------

  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspects the sales Postgres database and returns its tables, columns, primary keys, foreign keys, unique/check constraints, and row counts for the signed-in user's company.",
      inputSchema: z
        .object({
          includeStaging: z
            .boolean()
            .default(true)
            .describe("When true (default), includes staging tables alongside normalized public 3NF tables."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        tables: z.array(schemaTableSchema),
        designNotes: z.array(z.string()),
        seedHint: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ includeStaging }) => {
      try {
        const result = await forTenant(ctx, async (client) => {
          const schemas = includeStaging ? ["public", "staging"] : ["public"];

          const [tablesRes, columnsRes, constraintsRes, countRes] = await Promise.all([
            client.query<{ table_schema: string; table_name: string }>(
              `SELECT table_schema, table_name
               FROM information_schema.tables
               WHERE table_type = 'BASE TABLE'
                 AND table_schema = ANY($1::text[])
                 AND table_name <> 'schema_migrations'
               ORDER BY CASE table_schema WHEN 'public' THEN 0 ELSE 1 END, table_name ASC`,
              [schemas],
            ),
            client.query<{
              table_schema: string;
              table_name: string;
              column_name: string;
              data_type: string;
              is_nullable: string;
              column_default: string | null;
            }>(
              `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default
               FROM information_schema.columns
               WHERE table_schema = ANY($1::text[])
                 AND table_name <> 'schema_migrations'
               ORDER BY table_schema, table_name, ordinal_position ASC`,
              [schemas],
            ),
            client.query<{
              table_schema: string;
              table_name: string;
              conname: string;
              contype: string;
              definition: string;
            }>(
              `SELECT
                 n.nspname AS table_schema,
                 c.relname AS table_name,
                 con.conname,
                 con.contype::text AS contype,
                 pg_get_constraintdef(con.oid) AS definition
               FROM pg_constraint con
               INNER JOIN pg_class c ON c.oid = con.conrelid
               INNER JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = ANY($1::text[])
                 AND c.relname <> 'schema_migrations'
                 AND con.contype IN ('p', 'f', 'u', 'c')
               ORDER BY n.nspname, c.relname, con.contype, con.conname`,
              [schemas],
            ),
            client.query<{ table_key: string; row_count: number }>(
              `SELECT 'public.customers' AS table_key, COUNT(*)::int AS row_count FROM public.customers WHERE org_id = $1
               UNION ALL SELECT 'public.categories', COUNT(*)::int FROM public.categories WHERE org_id = $1
               UNION ALL SELECT 'public.products', COUNT(*)::int FROM public.products WHERE org_id = $1
               UNION ALL SELECT 'public.orders', COUNT(*)::int FROM public.orders WHERE org_id = $1
               UNION ALL SELECT 'public.order_items', COUNT(*)::int FROM public.order_items WHERE org_id = $1
               UNION ALL SELECT 'public.company_settings', COUNT(*)::int FROM public.company_settings WHERE org_id = $1
               UNION ALL SELECT 'staging.flat_sales', COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1`,
              [ctx.orgId],
            ),
          ]);

          const countMap = new Map(countRes.rows.map((r) => [r.table_key, Number(r.row_count)]));
          const tables: SchemaTable[] = tablesRes.rows.map((t) => {
            const key = `${t.table_schema}.${t.table_name}`;
            const columns = columnsRes.rows
              .filter((c) => c.table_schema === t.table_schema && c.table_name === t.table_name)
              .map((c) => ({
                name: c.column_name,
                dataType: c.data_type,
                nullable: c.is_nullable === "YES",
                defaultValue: c.column_default,
              }));
            const constraints = constraintsRes.rows
              .filter((c) => c.table_schema === t.table_schema && c.table_name === t.table_name)
              .flatMap((c) => {
                const type = mapConstraintType(c.contype);
                return type ? [{ name: c.conname, type, definition: c.definition }] : [];
              });
            return {
              schema: t.table_schema,
              table: t.table_name,
              columns,
              constraints,
              companyRowCount: countMap.has(key) ? (countMap.get(key) ?? 0) : null,
            };
          });

          const totalPublicRows =
            (countMap.get("public.customers") ?? 0) +
            (countMap.get("public.orders") ?? 0) +
            (countMap.get("public.products") ?? 0);

          const designNotes = [
            "Every business table carries org_id in its PRIMARY KEY and FOREIGN KEYs and enforces forced Row-Level Security on current_setting('app.tenant_id', true).",
            "public.order_items.unit_price copies the sale price at order time so catalog updates never rewrite past invoices.",
            "Per-company settings live in public.company_settings and are cached in Workers KV under org:<orgId>:settings.",
          ];

          return {
            tables,
            designNotes,
            seedHint: totalPublicRows === 0 ? emptyOrgHint(ctx) : null,
          };
        });

        const summaryLines = result.tables.map((t) => {
          const pk = t.constraints.find((c) => c.type === "PRIMARY KEY")?.definition ?? "none";
          const countPart = t.companyRowCount !== null ? ` â€” ${t.companyRowCount} row(s)` : "";
          return `- ${t.schema}.${t.table} (${t.columns.length} columns${countPart}) | PK: ${pk}`;
        });

        const text =
          `Sales database schema for ${ctx.orgName} (${result.tables.length} tables):\n` +
          summaryLines.join("\n") +
          (result.seedHint ? `\n\nNote: ${result.seedHint}` : "");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationName: ctx.orgName,
            tables: result.tables,
            designNotes: result.designNotes,
            seedHint: result.seedHint,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not inspect schema: ${error instanceof Error ? error.message : "unexpected database error"}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Runs one of ten fixed, parameterized read-only SQL queries against the normalized 3NF sales tables for the signed-in user's company. Never accepts raw SQL or company IDs.",
      inputSchema: z
        .object({
          question: z
            .enum(BUSINESS_QUESTIONS)
            .describe("Which fixed business question to answer."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(25)
            .default(10)
            .describe("Maximum number of ranked rows to return (1 to 25; default 10)."),
        })
        .strict(),
      outputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS),
        title: z.string(),
        organizationName: z.string(),
        rowCount: z.number().int(),
        rows: z.array(z.record(z.string(), z.unknown())),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ question, limit }) => {
      const spec = QUESTION_SPECS[question];
      try {
        const rows = await forTenant(ctx, async (client) => {
          const params = spec.usesLimit ? [ctx.orgId, limit] : [ctx.orgId];
          const res = await client.query<Record<string, unknown>>(spec.sql, params);
          return res.rows;
        });

        const text =
          rows.length === 0
            ? `${spec.title} (${ctx.orgName}): 0 rows returned.\n${spec.note}`
            : `${spec.title} (${ctx.orgName}, ${rows.length} row(s)):\n${formatRowsAsLines(rows)}\n\nNote: ${spec.note}`;

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            question,
            title: spec.title,
            organizationName: ctx.orgName,
            rowCount: rows.length,
            rows,
            note: spec.note,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not run business question "${question}": ${error instanceof Error ? error.message : "unexpected database error"}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs. 3NF schema",
      description:
        "Runs the same analysis against staging.flat_sales and the normalized 3NF tables for the signed-in user's company to show concrete anomalies prevented by normalization.",
      inputSchema: z
        .object({
          comparison: z
            .enum(COMPARISON_MODES)
            .default("all")
            .describe("Which anomaly comparison to run (default: all)."),
        })
        .strict(),
      outputSchema: z.object({
        comparison: z.enum(COMPARISON_MODES),
        organizationName: z.string(),
        hasData: z.boolean(),
        findings: z.array(
          z.object({
            topic: z.string(),
            anomalyType: z.string(),
            flatResult: z.array(z.record(z.string(), z.unknown())),
            normalizedResult: z.array(z.record(z.string(), z.unknown())),
            explanation: z.string(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ comparison }) => {
      try {
        const { hasData, findings } = await forTenant(ctx, async (client) => {
          const existsRes = await client.query<{ flat_count: number; norm_count: number }>(
            `SELECT
               (SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_count,
               (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS norm_count`,
            [ctx.orgId],
          );
          if ((existsRes.rows[0]?.flat_count ?? 0) === 0 && (existsRes.rows[0]?.norm_count ?? 0) === 0) {
            return { hasData: false, findings: [] };
          }

          const wantCities = comparison === "customer_cities" || comparison === "all";
          const wantProducts = comparison === "product_revenue" || comparison === "all";
          const wantPrices = comparison === "catalog_price_drift" || comparison === "all";
          const wantDeleted = comparison === "deleted_order_impact" || comparison === "all";
          const emptyRows = Promise.resolve({ rows: [] as Record<string, unknown>[], rowCount: 0 });

          const [
            flatCities,
            normCities,
            flatBadRows,
            normProducts,
            flatPriceDrift,
            normPriceHistory,
            flatAtRiskCustomers,
            normPreservedAndUnordered,
          ] = await Promise.all([
            wantCities
              ? client.query<Record<string, unknown>>(
                  `SELECT customer_id, MIN(customer_name) AS customer_name,
                          ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_in_flat_table,
                          COUNT(DISTINCT customer_city)::int AS distinct_city_count
                   FROM staging.flat_sales
                   WHERE org_id = $1
                   GROUP BY customer_id
                   HAVING COUNT(DISTINCT customer_city) > 1
                   ORDER BY customer_id ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
            wantCities
              ? client.query<Record<string, unknown>>(
                  `SELECT c.customer_id, c.name AS customer_name, c.city AS authoritative_city
                   FROM public.customers c
                   WHERE c.org_id = $1
                     AND c.customer_id IN (
                       SELECT f.customer_id FROM staging.flat_sales f
                       WHERE f.org_id = $1
                       GROUP BY f.customer_id HAVING COUNT(DISTINCT f.customer_city) > 1
                     )
                   ORDER BY c.customer_id ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
            wantProducts
              ? client.query<Record<string, unknown>>(
                  `SELECT product_sku, product_name, COUNT(*)::int AS row_count,
                          SUM(quantity)::int AS reported_units
                   FROM staging.flat_sales
                   WHERE org_id = $1 AND order_status IN ('completed', 'shipped')
                     AND position(',' IN product_sku) > 0
                   GROUP BY product_sku, product_name
                   ORDER BY product_sku ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
            wantProducts
              ? client.query<Record<string, unknown>>(
                  `SELECT p.product_id, p.name AS canonical_product_name,
                          SUM(oi.quantity)::int AS true_units_sold,
                          ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS true_revenue
                   FROM public.products p
                   INNER JOIN public.order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
                   INNER JOIN public.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                   WHERE p.org_id = $1 AND o.status IN ('completed', 'shipped')
                   GROUP BY p.product_id, p.name
                   ORDER BY p.product_id ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
            wantPrices
              ? client.query<Record<string, unknown>>(
                  `SELECT product_sku,
                          ARRAY_AGG(DISTINCT unit_price::float8 ORDER BY unit_price::float8) AS unit_prices_in_flat_table
                   FROM staging.flat_sales
                   WHERE org_id = $1 AND position(',' IN product_sku) = 0
                   GROUP BY product_sku HAVING COUNT(DISTINCT unit_price) > 1
                   ORDER BY product_sku ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
            wantPrices
              ? client.query<Record<string, unknown>>(
                  `SELECT p.product_id, p.name AS product_name,
                          p.catalog_price::float8 AS current_catalog_price,
                          ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS accurate_historical_revenue
                   FROM public.products p
                   INNER JOIN public.order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
                   INNER JOIN public.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                   WHERE p.org_id = $1 AND o.status IN ('completed', 'shipped')
                   GROUP BY p.product_id, p.name, p.catalog_price
                   HAVING COUNT(DISTINCT oi.unit_price) > 1
                   ORDER BY p.product_id ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
            wantDeleted
              ? client.query<Record<string, unknown>>(
                  `SELECT customer_id, MIN(customer_name) AS customer_name, MIN(customer_city) AS customer_city
                   FROM staging.flat_sales
                   WHERE org_id = $1
                   GROUP BY customer_id
                   HAVING COUNT(*) = COUNT(*) FILTER (WHERE order_status = 'cancelled')
                   ORDER BY customer_id ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
            wantDeleted
              ? client.query<Record<string, unknown>>(
                  `SELECT 'customer_safe_without_active_orders' AS record_kind, cu.customer_id AS id, cu.name
                   FROM public.customers cu
                   LEFT JOIN public.orders o
                     ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND o.status <> 'cancelled'
                   WHERE cu.org_id = $1 AND o.order_id IS NULL
                   ORDER BY cu.customer_id ASC`,
                  [ctx.orgId],
                )
              : emptyRows,
          ]);

          const out: Array<{
            topic: string;
            anomalyType: string;
            flatResult: Record<string, unknown>[];
            normalizedResult: Record<string, unknown>[];
            explanation: string;
          }> = [];

          if (wantCities) {
            out.push({
              topic: "customer_cities",
              anomalyType: "Update anomaly (3NF violation)",
              flatResult: flatCities.rows,
              normalizedResult: normCities.rows,
              explanation:
                "staging.flat_sales repeats customer_city per order line, causing conflicting cities when a customer moves. public.customers stores one authoritative city.",
            });
          }
          if (wantProducts) {
            out.push({
              topic: "product_revenue",
              anomalyType: "1NF repeating groups + product rename split",
              flatResult: flatBadRows.rows,
              normalizedResult: normProducts.rows,
              explanation:
                "3NF splits multi-product cells into atomic order_items rows and references canonical SKUs in public.products.",
            });
          }
          if (wantPrices) {
            out.push({
              topic: "catalog_price_drift",
              anomalyType: "Historical unit_price copy on purpose",
              flatResult: flatPriceDrift.rows,
              normalizedResult: normPriceHistory.rows,
              explanation:
                "public.order_items.unit_price preserves the exact historical sale price independently of public.products.catalog_price.",
            });
          }
          if (wantDeleted) {
            out.push({
              topic: "deleted_order_impact",
              anomalyType: "Delete & insert anomalies",
              flatResult: flatAtRiskCustomers.rows,
              normalizedResult: normPreservedAndUnordered.rows,
              explanation:
                "In 3NF, customers and products exist independently of orders so cancelled orders never erase customer records.",
            });
          }
          return { hasData: true, findings: out };
        });

        const text = !hasData
          ? emptyOrgHint(ctx)
          : findings
              .map(
                (f) =>
                  `### ${f.topic} (${f.anomalyType})\n${f.explanation}\n` +
                  `Flat (${f.flatResult.length}): ${formatRowsAsLines(f.flatResult) || "none"}\n` +
                  `3NF (${f.normalizedResult.length}): ${formatRowsAsLines(f.normalizedResult) || "none"}`,
              )
              .join("\n\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            comparison,
            organizationName: ctx.orgName,
            hasData,
            findings,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not compare designs: ${error instanceof Error ? error.message : "unexpected database error"}`,
            },
          ],
        };
      }
    },
  );

  // Step 06 production list tool: filters + cursor pagination inside forTenant.
  server.registerTool(
    "list_orders",
    {
      title: "List company orders",
      description:
        "Lists orders for the signed-in user's company with optional status, customer, product, and date-range filters plus cursor pagination. Always scoped to the verified caller's company.",
      inputSchema: z
        .object({
          status: z
            .enum(ORDER_STATUSES)
            .optional()
            .describe("Optional order status filter (completed, shipped, pending, or cancelled)."),
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional customer ID filter (for example CUST-001)."),
          productId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional product SKU filter (for example SKU-101)."),
          dateFrom: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Inclusive start date (YYYY-MM-DD)."),
          dateTo: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Inclusive end date (YYYY-MM-DD)."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .default(10)
            .describe("Maximum orders per page (1 to 50; default 10)."),
          cursor: z
            .string()
            .trim()
            .max(256)
            .optional()
            .describe("Opaque cursor returned by a previous list_orders call to fetch the next page."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        orders: z.array(orderSummarySchema),
        pageCount: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ status, customerId, productId, dateFrom, dateTo, limit, cursor }) => {
      if (dateFrom && dateTo && dateFrom > dateTo) {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid date range: dateFrom must be on or before dateTo." }],
        };
      }

      let decodedCursor: { orderDate: string; orderId: string } | null = null;
      if (cursor) {
        decodedCursor = decodeCursor(cursor);
        if (!decodedCursor) {
          return {
            isError: true,
            content: [{ type: "text", text: "Invalid pagination cursor. Omit cursor to start from the first page." }],
          };
        }
      }

      try {
        const rows = await forTenant(ctx, async (client) => {
          const conditions: string[] = ["o.org_id = $1"];
          const params: unknown[] = [ctx.orgId];

          if (status) {
            params.push(status);
            conditions.push(`o.status = $${params.length}`);
          }
          if (customerId) {
            params.push(customerId);
            conditions.push(`o.customer_id = $${params.length}`);
          }
          if (dateFrom) {
            params.push(dateFrom);
            conditions.push(`o.order_date >= $${params.length}::date`);
          }
          if (dateTo) {
            params.push(dateTo);
            conditions.push(`o.order_date <= $${params.length}::date`);
          }
          if (productId) {
            params.push(productId);
            conditions.push(
              `EXISTS (
                 SELECT 1 FROM public.order_items oi_filter
                 WHERE oi_filter.org_id = o.org_id
                   AND oi_filter.order_id = o.order_id
                   AND oi_filter.product_id = $${params.length}
               )`,
            );
          }
          if (decodedCursor) {
            params.push(decodedCursor.orderDate, decodedCursor.orderId);
            conditions.push(
              `(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length})`,
            );
          }

          params.push(limit + 1);
          const sql = `
            SELECT
              o.order_id,
              o.order_date,
              o.status,
              cu.customer_id,
              cu.name AS customer_name,
              cu.city AS customer_city,
              COUNT(oi.line_number)::int AS line_count,
              COALESCE(SUM(oi.quantity), 0)::int AS total_units,
              ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
            FROM public.orders o
            INNER JOIN public.customers cu
              ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
            LEFT JOIN public.order_items oi
              ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE ${conditions.join(" AND ")}
            GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.city
            ORDER BY o.order_date DESC, o.order_id DESC
            LIMIT $${params.length}
          `;

          const res = await client.query<{
            order_id: string;
            order_date: string | Date;
            status: OrderStatus;
            customer_id: string;
            customer_name: string;
            customer_city: string;
            line_count: number;
            total_units: number;
            order_total: number;
          }>(sql, params);
          return res.rows;
        });

        const hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        const orders = pageRows.map((row) => ({
          orderId: row.order_id,
          orderDate: formatDateOnly(row.order_date),
          status: row.status,
          customerId: row.customer_id,
          customerName: row.customer_name,
          customerCity: row.customer_city,
          lineCount: Number(row.line_count),
          totalUnits: Number(row.total_units),
          orderTotal: Number(row.order_total),
        }));

        const last = orders[orders.length - 1];
        const nextCursor = hasMore && last ? encodeCursor(last.orderDate, last.orderId) : null;

        const text =
          orders.length === 0
            ? `No matching orders found for ${ctx.orgName}.`
            : `Orders for ${ctx.orgName} (showing ${orders.length}${hasMore ? ", more available" : ""}):\n` +
              orders
                .map(
                  (o) =>
                    `- ${o.orderId} | ${o.orderDate} | ${o.status} | ${o.customerName} (${o.customerCity}) | ${o.totalUnits} units | ${o.orderTotal.toFixed(2)}`,
                )
                .join("\n") +
              (nextCursor ? `\nNext cursor: ${nextCursor}` : "");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationName: ctx.orgName,
            orders,
            pageCount: orders.length,
            hasMore,
            nextCursor,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not list orders: ${error instanceof Error ? error.message : "unexpected database error"}`,
            },
          ],
        };
      }
    },
  );

  // Single-order lookup returning identical "Order not found." for missing vs. cross-company IDs.
  server.registerTool(
    "get_order",
    {
      title: "Get order details",
      description:
        "Fetches a single order and its line items by order ID for the signed-in user's company. Returns an identical 'Order not found.' error whether the order does not exist or belongs to another company.",
      inputSchema: z
        .object({
          orderId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .describe("Order ID to retrieve (for example ORD-2025-001)."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        order: orderDetailSchema,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ orderId }) => {
      try {
        const order = await fetchOrderDetail(ctx, orderId);
        if (!order) {
          return {
            isError: true,
            content: [{ type: "text", text: ORDER_NOT_FOUND_MESSAGE }],
          };
        }

        const linesText = order.items
          .map(
            (i) =>
              `  ${i.lineNumber}. ${i.productId} (${i.productName}) x${i.quantity} @ ${i.unitPrice.toFixed(2)} = ${i.lineTotal.toFixed(2)}`,
          )
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text:
                `Order ${order.orderId} (${order.status}, ${order.orderDate}) for ${order.customerName} (${order.customerCity}):\n` +
                `${linesText}\nTotal: ${order.orderTotal.toFixed(2)} (${order.totalUnits} units)`,
            },
          ],
          structuredContent: {
            organizationName: ctx.orgName,
            order,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not fetch order: ${error instanceof Error ? error.message : "unexpected database error"}`,
            },
          ],
        };
      }
    },
  );

  // Step 06 summary tool: totals by month, product, or customer within context budget.
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Returns compact sales totals grouped by month, product, or customer for the signed-in user's company, with optional date-range and status filters.",
      inputSchema: z
        .object({
          groupBy: z
            .enum(["month", "product", "customer"])
            .default("month")
            .describe("Dimension to summarize by: month, product, or customer."),
          dateFrom: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Optional inclusive start date (YYYY-MM-DD)."),
          dateTo: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Optional inclusive end date (YYYY-MM-DD)."),
          status: z
            .enum(ORDER_STATUSES)
            .optional()
            .describe("Optional single status filter; defaults to completed and shipped orders."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(25)
            .default(12)
            .describe("Maximum summary buckets to return (1 to 25; default 12)."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        groupBy: z.enum(["month", "product", "customer"]),
        grandTotalRevenue: z.number(),
        totalOrders: z.number().int(),
        buckets: z.array(
          z.object({
            key: z.string(),
            label: z.string(),
            orderCount: z.number().int(),
            unitsSold: z.number().int(),
            revenue: z.number(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ groupBy, dateFrom, dateTo, status, limit }) => {
      if (dateFrom && dateTo && dateFrom > dateTo) {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid date range: dateFrom must be on or before dateTo." }],
        };
      }

      try {
        const buckets = await forTenant(ctx, async (client) => {
          const conditions: string[] = ["o.org_id = $1"];
          const params: unknown[] = [ctx.orgId];

          if (status) {
            params.push(status);
            conditions.push(`o.status = $${params.length}`);
          } else {
            conditions.push(`o.status IN ('completed', 'shipped')`);
          }
          if (dateFrom) {
            params.push(dateFrom);
            conditions.push(`o.order_date >= $${params.length}::date`);
          }
          if (dateTo) {
            params.push(dateTo);
            conditions.push(`o.order_date <= $${params.length}::date`);
          }

          params.push(limit);
          const limitPlaceholder = `$${params.length}`;
          const whereSql = conditions.join(" AND ");

          let sql: string;
          if (groupBy === "month") {
            sql = `
              SELECT
                to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS key,
                to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS label,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
              FROM public.orders o
              INNER JOIN public.order_items oi
                ON oi.org_id = o.org_id AND oi.order_id = o.order_id
              WHERE ${whereSql}
              GROUP BY date_trunc('month', o.order_date)
              ORDER BY key ASC
              LIMIT ${limitPlaceholder}
            `;
          } else if (groupBy === "product") {
            sql = `
              SELECT
                p.product_id AS key,
                p.name AS label,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
              FROM public.orders o
              INNER JOIN public.order_items oi
                ON oi.org_id = o.org_id AND oi.order_id = o.order_id
              INNER JOIN public.products p
                ON p.org_id = oi.org_id AND p.product_id = oi.product_id
              WHERE ${whereSql}
              GROUP BY p.product_id, p.name
              ORDER BY revenue DESC, p.product_id ASC
              LIMIT ${limitPlaceholder}
            `;
          } else {
            sql = `
              SELECT
                cu.customer_id AS key,
                cu.name AS label,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
              FROM public.orders o
              INNER JOIN public.order_items oi
                ON oi.org_id = o.org_id AND oi.order_id = o.order_id
              INNER JOIN public.customers cu
                ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
              WHERE ${whereSql}
              GROUP BY cu.customer_id, cu.name
              ORDER BY revenue DESC, cu.customer_id ASC
              LIMIT ${limitPlaceholder}
            `;
          }

          const res = await client.query<{
            key: string;
            label: string;
            order_count: number;
            units_sold: number;
            revenue: number;
          }>(sql, params);

          return res.rows.map((r) => ({
            key: r.key,
            label: r.label,
            orderCount: Number(r.order_count),
            unitsSold: Number(r.units_sold),
            revenue: Number(r.revenue),
          }));
        });

        const grandTotalRevenue =
          Math.round(buckets.reduce((sum, b) => sum + b.revenue, 0) * 100) / 100;
        const totalOrders = buckets.reduce((sum, b) => sum + b.orderCount, 0);

        const text =
          buckets.length === 0
            ? `No sales matching those filters for ${ctx.orgName}.`
            : `Sales summary for ${ctx.orgName} by ${groupBy} (total revenue: ${grandTotalRevenue.toFixed(2)}):\n` +
              buckets
                .map(
                  (b) =>
                    `- ${b.label} (${b.key}): ${b.orderCount} order(s), ${b.unitsSold} units, ${b.revenue.toFixed(2)}`,
                )
                .join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationName: ctx.orgName,
            groupBy,
            grandTotalRevenue,
            totalOrders,
            buckets,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not summarize sales: ${error instanceof Error ? error.message : "unexpected database error"}`,
            },
          ],
        };
      }
    },
  );

  // Step 06 transactional write tool: creates an order + line items in one transaction,
  // copying current products.catalog_price into order_items.unit_price.
  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Creates a new sales order and its line items in a single database transaction for the signed-in user's company. Automatically copies each product's current catalog_price into order_items.unit_price.",
      inputSchema: z
        .object({
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .describe("Customer ID in the caller's company (for example CUST-001)."),
          orderDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Order date in YYYY-MM-DD format (defaults to today's UTC date)."),
          status: z
            .enum(["pending", "completed", "shipped"])
            .default("pending")
            .describe("Initial order status (default: pending)."),
          items: z
            .array(
              z
                .object({
                  productId: z.string().trim().min(1).max(64).describe("Product SKU (for example SKU-101)."),
                  quantity: z.number().int().min(1).max(10_000).describe("Quantity ordered (positive integer)."),
                })
                .strict(),
            )
            .min(1)
            .max(25)
            .describe("One to 25 line items to include in the order."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        order: orderDetailSchema,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ customerId, orderDate, status, items }) => {
      const effectiveDate = orderDate ?? new Date().toISOString().slice(0, 10);
      const uniqueSkus = [...new Set(items.map((item) => item.productId))];

      try {
        const created = await forTenant(ctx, async (client) => {
          // Verify customer exists in the caller's company (RLS + explicit org_id).
          const customerRes = await client.query<{
            customer_id: string;
            name: string;
            email: string;
            city: string;
          }>(
            `SELECT customer_id, name, email, city
             FROM public.customers
             WHERE org_id = $1 AND customer_id = $2
             LIMIT 1`,
            [ctx.orgId, customerId],
          );
          const customer = customerRes.rows[0];
          if (!customer) {
            throw new Error(`Customer "${customerId}" was not found in your company.`);
          }

          // Load authoritative catalog prices for every requested product in caller's company.
          const productsRes = await client.query<{
            product_id: string;
            name: string;
            catalog_price: number;
          }>(
            `SELECT product_id, name, catalog_price::float8 AS catalog_price
             FROM public.products
             WHERE org_id = $1 AND product_id = ANY($2::text[])`,
            [ctx.orgId, uniqueSkus],
          );
          const productMap = new Map(
            productsRes.rows.map((p) => [
              p.product_id,
              { name: p.name, catalogPrice: Number(p.catalog_price) },
            ]),
          );

          const missingSkus = uniqueSkus.filter((sku) => !productMap.has(sku));
          if (missingSkus.length > 0) {
            throw new Error(`Unknown product SKU(s) in your company: ${missingSkus.join(", ")}.`);
          }

          const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
          const newOrderId = `ORD-${effectiveDate.slice(0, 4)}-${suffix}`;

          await client.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, $2, $3, $4::date, $5)`,
            [ctx.orgId, newOrderId, customer.customer_id, effectiveDate, status],
          );

          const createdItems: Array<{
            lineNumber: number;
            productId: string;
            productName: string;
            quantity: number;
            unitPrice: number;
            lineTotal: number;
          }> = [];

          for (let index = 0; index < items.length; index++) {
            const lineNumber = index + 1;
            const item = items[index];
            const product = productMap.get(item.productId)!;
            await client.query(
              `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [ctx.orgId, newOrderId, lineNumber, item.productId, item.quantity, product.catalogPrice],
            );
            const lineTotal = Math.round(item.quantity * product.catalogPrice * 100) / 100;
            createdItems.push({
              lineNumber,
              productId: item.productId,
              productName: product.name,
              quantity: item.quantity,
              unitPrice: product.catalogPrice,
              lineTotal,
            });
          }

          const totalUnits = createdItems.reduce((sum, i) => sum + i.quantity, 0);
          const orderTotal = Math.round(createdItems.reduce((sum, i) => sum + i.lineTotal, 0) * 100) / 100;

          return {
            orderId: newOrderId,
            orderDate: effectiveDate,
            status,
            customerId: customer.customer_id,
            customerName: customer.name,
            customerEmail: customer.email,
            customerCity: customer.city,
            lineCount: createdItems.length,
            totalUnits,
            orderTotal,
            items: createdItems,
          };
        });

        return {
          content: [
            {
              type: "text",
              text:
                `Created order ${created.orderId} (${created.status}, ${created.orderDate}) for ${created.customerName}: ` +
                `${created.lineCount} line(s), ${created.totalUnits} unit(s), total ${created.orderTotal.toFixed(2)}.`,
            },
          ],
          structuredContent: {
            organizationName: ctx.orgName,
            order: created,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not create order: ${error instanceof Error ? error.message : "validation or database error"}`,
            },
          ],
        };
      }
    },
  );

  // --------------------------------------------------------------------------
  // Multi-Tenant Company Management Tools (Step 07)
  // --------------------------------------------------------------------------

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists all companies the signed-in user belongs to along with their role in each company, and identifies which company the current OAuth token is bound to. A token speaks for one company for its entire lifetime; to work in another company, disconnect and reconnect in your AI client.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        currentCompany: z.object({
          name: z.string(),
          role: z.string(),
        }),
        companies: z.array(
          z.object({
            name: z.string(),
            role: z.string(),
            isCurrent: z.boolean(),
          }),
        ),
        switchInstructions: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const result = await getWorkerEnv()
        .AUTH_DB.prepare(
          `SELECT m."organizationId" AS orgId,
                  o."name" AS orgName,
                  m."role" AS role,
                  t."tier" AS tier
           FROM "member" m
           INNER JOIN "organization" o ON o."id" = m."organizationId"
           LEFT JOIN "tenants" t ON t."org_id" = o."id"
           WHERE m."userId" = ?
           ORDER BY o."name" ASC`,
        )
        .bind(ctx.userId)
        .all<CompanyMembershipRow>();

      const companies = (result.results ?? []).map((row) => ({
        name: row.orgName,
        role: row.role,
        isCurrent: row.orgId === ctx.orgId,
      }));

      const switchInstructions =
        "This connection is bound to one company for the lifetime of its OAuth token. " +
        "To work in a different company, disconnect this MCP server in Claude or ChatGPT and reconnect to pick another company during sign-in.";

      const text =
        `Current company: ${ctx.orgName} (${ctx.role})\n` +
        `Companies you belong to (${companies.length}):\n` +
        companies
          .map((c) => `- ${c.name} (${c.role})${c.isCurrent ? " [active connection]" : ""}`)
          .join("\n") +
        `\n\n${switchInstructions}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          currentCompany: { name: ctx.orgName, role: ctx.role },
          companies,
          switchInstructions,
        },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "Lists all members and their roles in the signed-in user's current company. Restricted to company admins; regular members receive a 403 Forbidden error.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        members: z.array(companyMemberSchema),
        total: z.number().int(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      if (!isCompanyAdmin(ctx.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: only company admins can list company members. Your current role in ${ctx.orgName} is "${ctx.role}".`,
            },
          ],
        };
      }

      const result = await getWorkerEnv()
        .AUTH_DB.prepare(
          `SELECT m."userId" AS userId, u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS createdAt
           FROM "member" m
           INNER JOIN "user" u ON u."id" = m."userId"
           WHERE m."organizationId" = ?
           ORDER BY m."createdAt" ASC, m."userId" ASC`,
        )
        .bind(ctx.orgId)
        .all<MemberRow>();

      const members: CompanyMember[] = (result.results ?? []).map((row) => ({
        name: row.name,
        email: row.email,
        role: row.role,
        joinedAt: formatIsoTimestamp(row.createdAt),
      }));

      const text =
        members.length === 0
          ? `No members found in ${ctx.orgName}.`
          : `Members of ${ctx.orgName} (${members.length}):\n` +
            members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationName: ctx.orgName,
          members,
          total: members.length,
        },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Returns the signed-in user's company settings (currency, fiscal year start month, and high-value sales threshold), cached in Workers KV under the company's tenant-scoped key.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        settings: companySettingsSchema,
        source: z.enum(["kv_cache", "database", "default"]),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const { settings, source } = await readCompanySettings(ctx);
        return {
          content: [
            {
              type: "text",
              text:
                `Settings for ${ctx.orgName} (source: ${source}):\n` +
                `- Currency: ${settings.currency}\n` +
                `- Fiscal year start month: ${settings.fiscalYearStartMonth}\n` +
                `- Sales alert threshold: ${settings.salesThreshold.toFixed(2)}`,
            },
          ],
          structuredContent: {
            organizationName: ctx.orgName,
            settings,
            source,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not read company settings: ${error instanceof Error ? error.message : "unexpected error"}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (admin only)",
      description:
        "Updates the signed-in user's company settings (currency, fiscal year start month, and sales alert threshold) in Postgres and clears the company's KV cache entry. Admin-only; regular members receive a 403 Forbidden error.",
      inputSchema: z
        .object({
          currency: z
            .string()
            .trim()
            .toUpperCase()
            .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO 4217 code (for example USD, EUR, GBP).")
            .describe("Three-letter uppercase ISO currency code (for example USD, EUR, GBP)."),
          fiscalYearStartMonth: z
            .number()
            .int()
            .min(1)
            .max(12)
            .describe("Month number (1 = January through 12 = December) when the fiscal year begins."),
          salesThreshold: z
            .number()
            .min(0)
            .max(100_000_000)
            .describe("Order or sales alert threshold amount (non-negative number)."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        settings: companySettingsSchema,
        cacheCleared: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ currency, fiscalYearStartMonth, salesThreshold }) => {
      if (!isCompanyAdmin(ctx.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: only company admins can update company settings. Your current role in ${ctx.orgName} is "${ctx.role}".`,
            },
          ],
        };
      }

      try {
        const { settings } = await writeCompanySettings(ctx, {
          currency,
          fiscalYearStartMonth,
          salesThreshold,
        });
        return {
          content: [
            {
              type: "text",
              text:
                `Updated settings for ${ctx.orgName}: currency=${settings.currency}, ` +
                `fiscalYearStartMonth=${settings.fiscalYearStartMonth}, salesThreshold=${settings.salesThreshold.toFixed(2)}. KV cache cleared.`,
            },
          ],
          structuredContent: {
            organizationName: ctx.orgName,
            settings,
            cacheCleared: true,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not update company settings: ${error instanceof Error ? error.message : "unexpected error"}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a company member (admin only)",
      description:
        "Creates a Better Auth organization invitation for a colleague to join the signed-in user's company. Admin-only. Returns an acceptance link for the server's signed-in acceptance page (no outbound email is sent; the invitee must sign in with a verified matching email).",
      inputSchema: z
        .object({
          email: z
            .string()
            .trim()
            .email()
            .max(254)
            .transform((v) => v.toLowerCase())
            .describe("Email address of the person to invite."),
          role: z
            .enum(["member", "admin"])
            .default("member")
            .describe("Role to assign when the invitation is accepted (member or admin; default: member)."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        invitationId: z.string(),
        email: z.string(),
        role: z.enum(["member", "admin"]),
        status: z.literal("pending"),
        expiresAt: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ email, role }) => {
      if (!isCompanyAdmin(ctx.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: only company admins can invite members. Your current role in ${ctx.orgName} is "${ctx.role}".`,
            },
          ],
        };
      }

      const db = getWorkerEnv().AUTH_DB;

      // Refuse inviting someone who is already a member of this company.
      const existingMember = await db
        .prepare(
          `SELECT m."id"
           FROM "member" m
           INNER JOIN "user" u ON u."id" = m."userId"
           WHERE m."organizationId" = ? AND lower(u."email") = ?
           LIMIT 1`,
        )
        .bind(ctx.orgId, email)
        .first<{ id: string }>();

      if (existingMember) {
        return {
          isError: true,
          content: [{ type: "text", text: `${email} is already a member of ${ctx.orgName}.` }],
        };
      }

      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const invitationId = crypto.randomUUID();

      // Expire any older pending invitation for the same email in this company, then insert the new one.
      await db.batch([
        db
          .prepare(
            `UPDATE "invitation"
             SET "status" = 'canceled'
             WHERE "organizationId" = ? AND lower("email") = ? AND "status" = 'pending'`,
          )
          .bind(ctx.orgId, email),
        db
          .prepare(
            `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
          )
          .bind(invitationId, ctx.orgId, email, role, expiresAt, nowIso, ctx.userId),
      ]);

      const acceptUrl = `${getServerOrigin()}/invitations/accept?id=${encodeURIComponent(invitationId)}`;

      return {
        content: [
          {
            type: "text",
            text:
              `Invitation created for ${email} to join ${ctx.orgName} as "${role}" (expires ${expiresAt}).\n` +
              `Share this acceptance URL with the invitee (no email is sent; they must sign in with a verified account matching ${email}):\n${acceptUrl}`,
          },
        ],
        structuredContent: {
          organizationName: ctx.orgName,
          invitationId,
          email,
          role,
          status: "pending" as const,
          expiresAt,
          acceptUrl,
        },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a company member (admin only)",
      description:
        "Removes a member from the signed-in user's current company by email address. Admin-only. The removed member loses MCP access to this company on their very next tool call. Never removes the last admin in a company.",
      inputSchema: z
        .object({
          memberEmail: z
            .string()
            .trim()
            .email()
            .max(254)
            .transform((v) => v.toLowerCase())
            .describe("Email address of the member to remove from your current company."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        removedEmail: z.string(),
        removedRole: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ memberEmail }) => {
      if (!isCompanyAdmin(ctx.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: only company admins can remove members. Your current role in ${ctx.orgName} is "${ctx.role}".`,
            },
          ],
        };
      }

      const db = getWorkerEnv().AUTH_DB;

      // Scope lookup strictly to ctx.orgId; returns identical "Member not found" for
      // non-existent emails or users belonging only to another company.
      const target = await db
        .prepare(
          `SELECT m."id" AS memberId, m."role" AS role, u."email" AS email
           FROM "member" m
           INNER JOIN "user" u ON u."id" = m."userId"
           WHERE m."organizationId" = ? AND lower(u."email") = ?
           LIMIT 1`,
        )
        .bind(ctx.orgId, memberEmail)
        .first<{ memberId: string; role: string; email: string }>();

      if (!target) {
        return {
          isError: true,
          content: [{ type: "text", text: MEMBER_NOT_FOUND_MESSAGE }],
        };
      }

      // Guard against removing the last admin in a company.
      if (isCompanyAdmin(target.role)) {
        const allMembers = await db
          .prepare(`SELECT "role" FROM "member" WHERE "organizationId" = ?`)
          .bind(ctx.orgId)
          .all<{ role: string }>();
        const adminCount = (allMembers.results ?? []).filter((m) => isCompanyAdmin(m.role)).length;
        if (adminCount <= 1) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Cannot remove ${target.email}: they are the last admin of ${ctx.orgName}. Promote another admin first.`,
              },
            ],
          };
        }
      }

      await db
        .prepare(`DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ?`)
        .bind(target.memberId, ctx.orgId)
        .run();

      return {
        content: [
          {
            type: "text",
            text: `Removed ${target.email} (${target.role}) from ${ctx.orgName}. Their active access tokens for this company will be rejected on the next request.`,
          },
        ],
        structuredContent: {
          organizationName: ctx.orgName,
          removedEmail: target.email,
          removedRole: target.role,
        },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Step 08: Search by Meaning with pgvector (Workers AI bge-m3 + Forced RLS)
  // --------------------------------------------------------------------------

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a company policy document (admin only)",
      description:
        "Splits a sales policy document into one passage per rule, embeds each rule with Workers AI (@cf/baai/bge-m3, 1,024 dimensions), and stores it for the signed-in company under forced Row-Level Security. Admin-only (members receive 403 Forbidden). Re-adding a document with the same title atomically replaces the previous version and its passages in one transaction.",
      inputSchema: z
        .object({
          title: z
            .string()
            .trim()
            .min(1)
            .max(160)
            .describe("Policy document title, e.g. 'Discount Policy', 'Returns Policy', or 'Credit Terms'."),
          content: z
            .string()
            .trim()
            .min(1)
            .max(12000)
            .describe(
              "Policy rules text, written with one rule per line (up to 50 rules). Markdown '#' headings and blank lines are skipped.",
            ),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        documentId: z.string(),
        title: z.string(),
        passageCount: z.number().int(),
        replacedPreviousVersion: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ title, content }) => {
      if (!isCompanyAdmin(ctx.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: only company admins can add or update policy documents. Your current role in ${ctx.orgName} is "${ctx.role}".`,
            },
          ],
        };
      }

      let documentId: string;
      try {
        documentId = slugifyDocumentTitle(title);
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : "Invalid policy document title.",
            },
          ],
        };
      }

      const passages = splitPolicyPassages(content);
      if (passages.length === 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Policy document contains no rule passages. Provide at least one non-empty rule line.",
            },
          ],
        };
      }
      if (passages.length > MAX_POLICY_PASSAGES_PER_DOCUMENT) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Policy document has ${passages.length} rules, exceeding the maximum of ${MAX_POLICY_PASSAGES_PER_DOCUMENT} rules per document. Split it into smaller topic documents.`,
            },
          ],
        };
      }

      try {
        const vectors = await embedTexts(
          passages.map((p) => p.content),
          getWorkerEnv(),
        );

        const result = await forTenant(ctx, async (client) => {
          const existing = await client.query<{ document_id: string }>(
            `SELECT document_id
             FROM public.policy_documents
             WHERE org_id = $1 AND document_id = $2`,
            [ctx.orgId, documentId],
          );
          const replacedPreviousVersion = existing.rows.length > 0;

          await client.query(
            `INSERT INTO public.policy_documents (org_id, document_id, title, source, updated_at)
             VALUES ($1, $2, $3, $4, now())
             ON CONFLICT (org_id, document_id)
             DO UPDATE SET title = EXCLUDED.title, source = EXCLUDED.source, updated_at = now()`,
            [ctx.orgId, documentId, title, "mcp"],
          );

          await client.query(
            `DELETE FROM public.policy_passages
             WHERE org_id = $1 AND document_id = $2`,
            [ctx.orgId, documentId],
          );

          for (let i = 0; i < passages.length; i++) {
            const passage = passages[i];
            const vecLiteral = formatPgVector(vectors[i]);
            await client.query(
              `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
               VALUES ($1, $2, $3, $4, $5::vector)`,
              [ctx.orgId, documentId, passage.line, passage.content, vecLiteral],
            );
          }

          return { replacedPreviousVersion };
        });

        const actionWord = result.replacedPreviousVersion ? "Replaced" : "Added";
        return {
          content: [
            {
              type: "text",
              text: `${actionWord} policy document "${title}" (${documentId}) with ${passages.length} rule passage(s) for ${ctx.orgName}.`,
            },
          ],
          structuredContent: {
            organizationName: ctx.orgName,
            documentId,
            title,
            passageCount: passages.length,
            replacedPreviousVersion: result.replacedPreviousVersion,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not store policy document: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search company sales policies with citations",
      description:
        "Searches the signed-in company's sales policy passages by meaning (discounts, returns, credit terms, and uploaded company rules). Returns up to three passages with their exact document title, 1-based line number, and similarity score — always cite the document and line in your answer. When nothing meets the similarity threshold, returns abstained: true — tell the user plainly that the company's policies do not cover the question rather than guessing.",
      inputSchema: z
        .object({
          question: z
            .string()
            .trim()
            .min(1)
            .max(500)
            .describe("Policy question in natural language, e.g. 'can I give a 15% discount to a new customer?'."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        question: z.string(),
        abstained: z.boolean(),
        threshold: z.number(),
        message: z.string(),
        passages: z.array(
          z.object({
            documentId: z.string(),
            document: z.string(),
            line: z.number().int(),
            text: z.string(),
            similarity: z.number(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ question }) => {
      try {
        const queryVector = formatPgVector(await embedText(question, getWorkerEnv()));

        const rows = await forTenant(ctx, async (client) => {
          const res = await client.query<{
            document_id: string;
            document: string;
            line: number;
            text: string;
            similarity: number | string;
          }>(
            `SELECT
               d.document_id,
               d.title AS document,
               p.line,
               p.content AS text,
               1 - (p.embedding <=> $2::vector) AS similarity
             FROM public.policy_passages p
             INNER JOIN public.policy_documents d
               ON d.org_id = p.org_id AND d.document_id = p.document_id
             WHERE p.org_id = $1
               AND p.embedding IS NOT NULL
             ORDER BY p.embedding <=> $2::vector ASC, p.document_id ASC, p.line ASC
             LIMIT $3`,
            [ctx.orgId, queryVector, 3],
          );
          return res.rows;
        });

        const passages = rows
          .map((row) => ({
            documentId: row.document_id,
            document: row.document,
            line: Number(row.line),
            text: row.text,
            similarity: Math.round(Number(row.similarity) * 10000) / 10000,
          }))
          .filter((row) => row.similarity >= POLICY_SIMILARITY_THRESHOLD);

        if (passages.length === 0) {
          const message =
            `No policy passage for ${ctx.orgName} met the similarity threshold (${POLICY_SIMILARITY_THRESHOLD}). ` +
            "State clearly that the company's policies do not cover this question and suggest checking with a manager — do not guess.";
          return {
            content: [{ type: "text", text: message }],
            structuredContent: {
              organizationName: ctx.orgName,
              question,
              abstained: true,
              threshold: POLICY_SIMILARITY_THRESHOLD,
              message,
              passages: [],
            },
          };
        }

        const formatted = passages
          .map(
            (p, idx) =>
              `${idx + 1}. [${p.document}, line ${p.line}] (similarity ${p.similarity.toFixed(3)}): ${p.text}`,
          )
          .join("\n");
        const message = `Found ${passages.length} matching policy passage(s) for ${ctx.orgName}. Cite the document and line number when answering:\n${formatted}`;

        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            organizationName: ctx.orgName,
            question,
            abstained: false,
            threshold: POLICY_SIMILARITY_THRESHOLD,
            message,
            passages,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Policy search failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find catalog products by meaning",
      description:
        "Searches the signed-in company's product catalog by meaning using pgvector embeddings over product descriptions (for example, 'something for keeping vaccines cold during shipping'). Cite the returned product SKU, name, and description in your reply.",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(1)
            .max(500)
            .describe("Natural-language description of what the buyer needs, e.g. 'something for keeping vaccines cold'."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(10)
            .default(5)
            .describe("Maximum number of matching products to return (1 to 10; default 5)."),
        })
        .strict(),
      outputSchema: z.object({
        organizationName: z.string(),
        query: z.string(),
        threshold: z.number(),
        products: z.array(
          z.object({
            productId: z.string(),
            name: z.string(),
            categoryName: z.string(),
            catalogPrice: z.number(),
            description: z.string(),
            similarity: z.number(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ query, limit }) => {
      try {
        const workerEnv = getWorkerEnv();
        const queryVector = formatPgVector(await embedText(query, workerEnv));

        const rows = await forTenant(ctx, async (client) => {
          const unembedded = await client.query<{
            product_id: string;
            name: string;
            description: string;
          }>(
            `SELECT product_id, name, description
             FROM public.products
             WHERE org_id = $1
               AND description_embedding IS NULL
               AND length(trim(description)) > 0
             ORDER BY product_id ASC`,
            [ctx.orgId],
          );

          if (unembedded.rows.length > 0) {
            const vectors = await embedTexts(
              unembedded.rows.map((r) => `${r.name}. ${r.description}`),
              workerEnv,
            );
            for (let i = 0; i < unembedded.rows.length; i++) {
              await client.query(
                `UPDATE public.products
                 SET description_embedding = $3::vector
                 WHERE org_id = $1 AND product_id = $2`,
                [ctx.orgId, unembedded.rows[i].product_id, formatPgVector(vectors[i])],
              );
            }
          }

          const res = await client.query<{
            product_id: string;
            name: string;
            category_name: string;
            catalog_price: number | string;
            description: string;
            similarity: number | string;
          }>(
            `SELECT
               p.product_id,
               p.name,
               c.name AS category_name,
               p.catalog_price,
               p.description,
               1 - (p.description_embedding <=> $2::vector) AS similarity
             FROM public.products p
             INNER JOIN public.categories c
               ON c.org_id = p.org_id AND c.category_id = p.category_id
             WHERE p.org_id = $1
               AND p.description_embedding IS NOT NULL
             ORDER BY p.description_embedding <=> $2::vector ASC, p.product_id ASC
             LIMIT $3`,
            [ctx.orgId, queryVector, limit],
          );
          return res.rows;
        });

        const products = rows
          .map((row) => ({
            productId: row.product_id,
            name: row.name,
            categoryName: row.category_name,
            catalogPrice: Math.round(Number(row.catalog_price) * 100) / 100,
            description: row.description,
            similarity: Math.round(Number(row.similarity) * 10000) / 10000,
          }))
          .filter((row) => row.similarity >= PRODUCT_SIMILARITY_THRESHOLD);

        const text =
          products.length === 0
            ? `No catalog products in ${ctx.orgName} matched "${query}" above similarity threshold ${PRODUCT_SIMILARITY_THRESHOLD}.`
            : `Found ${products.length} matching product(s) in ${ctx.orgName}:\n` +
              products
                .map(
                  (p, i) =>
                    `${i + 1}. ${p.productId} — ${p.name} (${p.categoryName}, $${p.catalogPrice.toFixed(2)}, similarity ${p.similarity.toFixed(3)}): ${p.description}`,
                )
                .join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationName: ctx.orgName,
            query,
            threshold: PRODUCT_SIMILARITY_THRESHOLD,
            products,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Product search failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  );

  // --------------------------------------------------------------------------
  // Tenant-Scoped MCP Resources & Prompts (all scoped via TenantContext)
  // --------------------------------------------------------------------------

  server.registerResource(
    "company_settings",
    "stockroom://company/settings",
    {
      title: "Current company settings",
      description: "Read the signed-in user's company settings as JSON (private to the caller's company).",
      mimeType: "application/json",
    },
    async (uri) => {
      const { settings, source } = await readCompanySettings(ctx);
      return {
        _meta: { cacheScope: "private" },
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                organizationName: ctx.orgName,
                settings,
                source,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "order",
    new ResourceTemplate("stockroom://orders/{orderId}", {
      list: async () => {
        const rows = await forTenant(ctx, async (client) => {
          const res = await client.query<{
            order_id: string;
            order_date: string | Date;
            status: string;
          }>(
            `SELECT order_id, order_date, status
             FROM public.orders
             WHERE org_id = $1
             ORDER BY order_date DESC, order_id DESC
             LIMIT 25`,
            [ctx.orgId],
          );
          return res.rows;
        });

        return {
          _meta: { cacheScope: "private" },
          resources: rows.map((row) => ({
            uri: `stockroom://orders/${row.order_id}`,
            name: row.order_id,
            title: `Order ${row.order_id}`,
            description: `${row.status} order on ${formatDateOnly(row.order_date)}`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Company sales order",
      description: "Read a single sales order and its line items as JSON (strictly scoped to the caller's company).",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = typeof variables.orderId === "string" ? variables.orderId.trim() : "";
      if (!rawId || rawId.length > 64) {
        throw new ResourceNotFoundError(uri.href, ORDER_NOT_FOUND_MESSAGE);
      }
      const order = await fetchOrderDetail(ctx, rawId);
      if (!order) {
        throw new ResourceNotFoundError(uri.href, ORDER_NOT_FOUND_MESSAGE);
      }
      return {
        _meta: { cacheScope: "private" },
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(order, null, 2),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "company_sales_brief",
    {
      title: "Company sales brief",
      description:
        "Builds a concise executive sales briefing prompt for the signed-in user's company, optionally centered on one order ID belonging to this company.",
      argsSchema: z
        .object({
          orderId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional order ID belonging to your company to highlight in the briefing."),
          focus: z
            .string()
            .trim()
            .max(80)
            .optional()
            .describe("Optional topic to focus on (for example top customers or monthly trend)."),
        })
        .strict(),
    },
    async ({ orderId, focus }) => {
      let orderNote = "";
      if (orderId) {
        const order = await fetchOrderDetail(ctx, orderId);
        if (!order) {
          throw new Error(ORDER_NOT_FOUND_MESSAGE);
        }
        orderNote =
          ` Highlight order ${order.orderId} (${order.status}, ${order.orderDate}, ` +
          `customer ${order.customerName}, total ${order.orderTotal.toFixed(2)}).`;
      }

      const focusNote = focus ? ` Focus especially on: ${focus}.` : "";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Prepare a short executive sales briefing for ${ctx.orgName}. ` +
                `Use get_company_settings, get_sales_summary, and list_orders so all figures reflect this company's currency and threshold.` +
                orderNote +
                focusNote,
            },
          },
        ],
      };
    },
  );

  return server;
}


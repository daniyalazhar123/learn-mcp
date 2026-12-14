import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { Client, type ClientConfig } from "pg";
import { z } from "zod";

// Verified identity resolved on every /mcp request from the OAuth JWT plus a
// live membership lookup in D1. Tools never accept userId or orgId as input.
export interface CallerContext {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
  userName: string;
}

export const ORDER_STATUSES = ["completed", "shipped", "pending", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CREATE_ORDER_STATUSES = ["pending", "completed", "shipped"] as const;
export type CreateOrderStatus = (typeof CREATE_ORDER_STATUSES)[number];

export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export type SummaryGroupBy = (typeof SUMMARY_GROUP_BY)[number];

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

// Recoverable, tenant-safe error class for validation and "not found" outcomes.
// Identical messages are used whether a record does not exist or belongs to
// another company (book lesson 19.10 — closing the existence-oracle gap).
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

export const NOT_FOUND_CUSTOMER_MESSAGE = "Customer not found.";
export const NOT_FOUND_PRODUCTS_MESSAGE = "One or more products were not found.";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

const isoDateSchema = z
  .string()
  .regex(ISO_DATE_RE, "Date must be in YYYY-MM-DD format.")
  .refine(isValidIsoDate, "Date must be a valid calendar date.");

const companyMemberSchema = z.object({
  userId: z.string(),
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

const orderSummaryItemSchema = z.object({
  orderId: z.string(),
  orderDate: z.string(),
  status: z.enum(ORDER_STATUSES),
  customerId: z.string(),
  customerName: z.string(),
  lineCount: z.number().int(),
  totalUnits: z.number().int(),
  orderTotal: z.number(),
});

const createdOrderLineSchema = z.object({
  lineNumber: z.number().int(),
  productId: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPrice: z.number(),
  lineTotal: z.number(),
});

type CompanyMember = z.infer<typeof companyMemberSchema>;
type SchemaTable = z.infer<typeof schemaTableSchema>;
type OrderSummaryItem = z.infer<typeof orderSummaryItemSchema>;

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
}

interface WorkerEnvWithHyperdrive {
  AUTH_DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
}

export function isCompanyAdmin(role: string): boolean {
  return role
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .some((part) => part === "admin" || part === "owner");
}

function formatIsoTimestamp(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function todayUtcIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

// Reads the pooled connection config exclusively from Cloudflare Hyperdrive.
// Uses Hyperdrive's structured fields (host, port, user, password, database)
// rather than re-parsing connectionString as a URL, so passwords containing
// reserved URL characters (such as `@`) work reliably in both local Miniflare
// Hyperdrive and production Cloudflare Hyperdrive.
// The Worker holds no raw Neon DATABASE_URL secret in Step 06.
export function getHyperdriveClientConfig(): ClientConfig {
  const workerEnv = env as unknown as WorkerEnvWithHyperdrive;
  const hd = workerEnv.HYPERDRIVE;
  if (!hd?.host || !hd.database || !hd.user) {
    throw new Error(
      "HYPERDRIVE binding is not configured. Bind HYPERDRIVE in wrangler.jsonc and set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .dev.vars for local development.",
    );
  }
  return {
    host: hd.host,
    port: hd.port,
    user: hd.user,
    password: hd.password,
    database: hd.database,
  };
}

// Logs only the tool label and Postgres SQLSTATE code — NEVER row values,
// query parameters, customer names, or connection strings (book lesson 19.10).
function logSafeDbFailure(operation: string, error: unknown): void {
  const pgCode =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : "UNKNOWN";
  console.error(`[db:${operation}] failed with code=${pgCode}`);
}

// Converts an arbitrary error into a clean, recoverable MCP error message
// without exposing Postgres row details, constraint data, or secrets.
function toSafeToolErrorMessage(operation: string, error: unknown): string {
  if (error instanceof ToolInputError) {
    return error.message;
  }
  logSafeDbFailure(operation, error);
  const pgCode =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : null;
  if (pgCode === "23505") {
    return "A conflicting record already exists. Please retry the operation.";
  }
  if (pgCode === "23514" || pgCode === "22P02") {
    return "The request contained an invalid field value. Check your inputs and try again.";
  }
  if (pgCode === "42501") {
    return "Operation was refused by database security policy.";
  }
  return `Could not complete ${operation}. Please retry or contact support.`;
}

// Single tenant-scoped transaction helper used by EVERY business data tool.
//
// Why one helper (book lessons 19.8 & 19.9):
//   1. Opens a short-lived pg.Client against Cloudflare Hyperdrive's connection pool,
//      attaching an 'error' listener so dropped sockets never crash the Worker.
//   2. Starts a transaction (`BEGIN`) and sets `app.tenant_id` with `is_local = true`
//      (`SELECT set_config('app.tenant_id', $1, true)`), using the verified token's
//      orgId as a bind parameter. Because `is_local = true`, Postgres clears the
//      setting automatically on COMMIT/ROLLBACK so a pooled connection can never
//      carry one company's tenant setting into the next request.
//   3. Commits on success or rolls back on any error before closing the client.
export async function forTenant<T>(
  ctx: Pick<CallerContext, "orgId">,
  fn: (client: Client) => Promise<T>,
  options?: { connectionStringOverride?: string },
): Promise<T> {
  const orgId = ctx.orgId?.trim();
  if (!orgId) {
    throw new ToolInputError("Authenticated company context is required.");
  }

  const clientConfig: ClientConfig = options?.connectionStringOverride
    ? { connectionString: options.connectionStringOverride }
    : getHyperdriveClientConfig();
  const client = new Client(clientConfig);
  let ending = false;
  client.on("error", (err) => {
    // Ignore expected socket-close notices emitted while client.end() tears down
    // the stream in Cloudflare Workers; log only a sanitized code otherwise.
    if (ending) return;
    logSafeDbFailure("pg_client", err);
  });

  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    ending = true;
    await client.end().catch(() => {});
  }
}

function emptyOrgHint(caller: CallerContext): string {
  return (
    `No sales rows were found for company "${caller.orgName}". ` +
    `Run \`npm run db:seed -- ${caller.orgId}\` to copy the Stockroom demo sales dataset into your company.`
  );
}

// Base64url cursor encoding/decoding for deterministic keyset pagination on
// (order_date DESC, order_id DESC).
interface OrdersCursor {
  d: string;
  id: string;
}

const ordersCursorSchema = z.object({
  d: isoDateSchema,
  id: z.string().min(1).max(64),
});

export function encodeOrdersCursor(orderDate: string, orderId: string): string {
  const payload = JSON.stringify({ d: orderDate, id: orderId });
  const bytes = new TextEncoder().encode(payload);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeOrdersCursor(rawCursor: string): OrdersCursor {
  try {
    const normalized = rawCursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return ordersCursorSchema.parse(parsed);
  } catch {
    throw new ToolInputError(
      "Invalid pagination cursor. Pass the exact `nextCursor` string returned by the previous `list_orders` call, or omit `cursor` to start from the first page.",
    );
  }
}

interface QuestionSpec {
  title: string;
  sql: string;
  usesLimit: boolean;
  note: string;
}

// Fixed, parameterized SQL queries for the 10 named business questions.
// Every query filters explicitly by org_id = $1 (defense-in-depth behind forced RLS)
// so even a query-level audit without RLS confirms strict tenant scoping.
export const QUESTION_SPECS: Record<BusinessQuestion, QuestionSpec> = {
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

// Fixed parameterized SQL for list_orders, get_sales_summary, create_order,
// describe_schema counts, and compare_designs. Exported in SERVER_SQL_QUERIES
// so automated query-level checks can inspect and execute every business query
// independently of RLS (book lesson 19.12).
export const LIST_ORDERS_SQL = `
  SELECT
    o.order_id,
    to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
    o.status,
    o.customer_id,
    cu.name AS customer_name,
    COUNT(oi.line_number)::int AS line_count,
    COALESCE(SUM(oi.quantity), 0)::int AS total_units,
    ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
  FROM public.orders o
  INNER JOIN public.customers cu
    ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  LEFT JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR o.customer_id = $4::text)
    AND ($5::text IS NULL OR o.status = $5::text)
    AND (
      $6::text IS NULL
      OR EXISTS (
        SELECT 1
        FROM public.order_items f_oi
        WHERE f_oi.org_id = o.org_id
          AND f_oi.order_id = o.order_id
          AND f_oi.product_id = $6::text
      )
    )
    AND (
      $7::date IS NULL
      OR (o.order_date, o.order_id) < ($7::date, $8::text)
    )
  GROUP BY o.order_id, o.order_date, o.status, o.customer_id, cu.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $9
`;

export const SALES_SUMMARY_TOTALS_SQL = `
  SELECT
    COUNT(DISTINCT o.order_id)::int AS order_count,
    COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
    ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS total_revenue
  FROM public.orders o
  INNER JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND o.status = ANY($4::text[])
`;

export const SALES_SUMMARY_SQL: Record<SummaryGroupBy, string> = {
  month: `
    SELECT
      to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
      COUNT(DISTINCT o.order_id)::int AS order_count,
      SUM(oi.quantity)::int AS units_sold,
      ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM public.orders o
    INNER JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
      AND o.status = ANY($4::text[])
    GROUP BY date_trunc('month', o.order_date)
    ORDER BY month ASC
    LIMIT $5
  `,
  product: `
    SELECT
      p.product_id,
      p.name AS product_name,
      c.name AS category_name,
      COUNT(DISTINCT o.order_id)::int AS order_count,
      SUM(oi.quantity)::int AS units_sold,
      ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM public.products p
    INNER JOIN public.categories c
      ON c.org_id = p.org_id AND c.category_id = p.category_id
    INNER JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    INNER JOIN public.orders o
      ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    WHERE p.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
      AND o.status = ANY($4::text[])
    GROUP BY p.product_id, p.name, c.name
    ORDER BY revenue DESC, p.product_id ASC
    LIMIT $5
  `,
  customer: `
    SELECT
      cu.customer_id,
      cu.name AS customer_name,
      cu.city,
      COUNT(DISTINCT o.order_id)::int AS order_count,
      SUM(oi.quantity)::int AS units_sold,
      ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM public.customers cu
    INNER JOIN public.orders o
      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
    INNER JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE cu.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
      AND o.status = ANY($4::text[])
    GROUP BY cu.customer_id, cu.name, cu.city
    ORDER BY revenue DESC, cu.customer_id ASC
    LIMIT $5
  `,
};

export const CREATE_ORDER_LOOKUP_CUSTOMER_SQL = `
  SELECT customer_id, name
  FROM public.customers
  WHERE org_id = $1 AND customer_id = $2
`;

export const CREATE_ORDER_LOOKUP_PRODUCTS_SQL = `
  SELECT product_id, name, catalog_price::float8 AS catalog_price
  FROM public.products
  WHERE org_id = $1 AND product_id = ANY($2::text[])
`;

export const CREATE_ORDER_INSERT_ORDER_SQL = `
  INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
  VALUES ($1, $2, $3, $4::date, $5)
`;

export const CREATE_ORDER_INSERT_ITEM_SQL = `
  INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
  VALUES ($1, $2, $3, $4, $5, $6)
`;

export const DESCRIBE_SCHEMA_COUNTS_SQL = `
  SELECT 'public.customers' AS table_key, COUNT(*)::int AS row_count FROM public.customers WHERE org_id = $1
  UNION ALL SELECT 'public.categories', COUNT(*)::int FROM public.categories WHERE org_id = $1
  UNION ALL SELECT 'public.products', COUNT(*)::int FROM public.products WHERE org_id = $1
  UNION ALL SELECT 'public.orders', COUNT(*)::int FROM public.orders WHERE org_id = $1
  UNION ALL SELECT 'public.order_items', COUNT(*)::int FROM public.order_items WHERE org_id = $1
  UNION ALL SELECT 'staging.flat_sales', COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1
`;

export const COMPARE_DESIGNS_SQL = {
  exists: `
    SELECT
      (SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_count,
      (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS norm_count
  `,
  flatCities: `
    SELECT
      customer_id,
      MIN(customer_name) AS customer_name,
      ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_in_flat_table,
      COUNT(DISTINCT customer_city)::int AS distinct_city_count,
      COUNT(*)::int AS total_rows
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_id
    HAVING COUNT(DISTINCT customer_city) > 1
    ORDER BY customer_id ASC
  `,
  normCities: `
    SELECT c.customer_id, c.name AS customer_name, c.city AS authoritative_city
    FROM public.customers c
    WHERE c.org_id = $1
      AND c.customer_id IN (
        SELECT f.customer_id
        FROM staging.flat_sales f
        WHERE f.org_id = $1
        GROUP BY f.customer_id
        HAVING COUNT(DISTINCT f.customer_city) > 1
      )
    ORDER BY c.customer_id ASC
  `,
  flatBadRows: `
    SELECT
      product_sku,
      product_name,
      COUNT(*)::int AS row_count,
      SUM(quantity)::int AS reported_units,
      ROUND(SUM(quantity * unit_price), 2)::float8 AS reported_revenue,
      CASE
        WHEN position(',' IN product_sku) > 0 THEN '1NF violation: multiple products in one cell'
        ELSE 'Update anomaly: same SKU split across multiple product names'
      END AS issue
    FROM staging.flat_sales
    WHERE org_id = $1
      AND order_status IN ('completed', 'shipped')
      AND (
        position(',' IN product_sku) > 0
        OR product_sku IN (
          SELECT product_sku
          FROM staging.flat_sales
          WHERE org_id = $1 AND position(',' IN product_sku) = 0
          GROUP BY product_sku
          HAVING COUNT(DISTINCT product_name) > 1
        )
      )
    GROUP BY product_sku, product_name
    ORDER BY product_sku ASC, product_name ASC
  `,
  normProducts: `
    SELECT
      p.product_id,
      p.name AS canonical_product_name,
      SUM(oi.quantity)::int AS true_units_sold,
      ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS true_revenue
    FROM public.products p
    INNER JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    INNER JOIN public.orders o
      ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    WHERE p.org_id = $1
      AND o.status IN ('completed', 'shipped')
      AND p.product_id IN ('SKU-101', 'SKU-102', 'SKU-103', 'SKU-201', 'SKU-401')
    GROUP BY p.product_id, p.name
    ORDER BY p.product_id ASC
  `,
  flatPriceDrift: `
    SELECT
      product_sku,
      ARRAY_AGG(DISTINCT unit_price::float8 ORDER BY unit_price::float8) AS unit_prices_in_flat_table,
      COUNT(DISTINCT unit_price)::int AS distinct_price_count
    FROM staging.flat_sales
    WHERE org_id = $1 AND position(',' IN product_sku) = 0
    GROUP BY product_sku
    HAVING COUNT(DISTINCT unit_price) > 1
    ORDER BY product_sku ASC
  `,
  normPriceHistory: `
    SELECT
      p.product_id,
      p.name AS product_name,
      p.catalog_price::float8 AS current_catalog_price,
      ARRAY_AGG(DISTINCT oi.unit_price::float8 ORDER BY oi.unit_price::float8) AS historical_sale_prices,
      ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS accurate_historical_revenue,
      ROUND(SUM(oi.quantity * p.catalog_price), 2)::float8 AS wrong_revenue_if_overwritten
    FROM public.products p
    INNER JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    INNER JOIN public.orders o
      ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    WHERE p.org_id = $1
      AND o.status IN ('completed', 'shipped')
    GROUP BY p.product_id, p.name, p.catalog_price
    HAVING COUNT(DISTINCT oi.unit_price) > 1
    ORDER BY p.product_id ASC
  `,
  flatAtRiskCustomers: `
    SELECT
      customer_id,
      MIN(customer_name) AS customer_name,
      MIN(customer_email) AS customer_email,
      MIN(customer_city) AS customer_city,
      COUNT(*)::int AS total_flat_rows,
      COUNT(*) FILTER (WHERE order_status = 'cancelled')::int AS cancelled_rows
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_id
    HAVING COUNT(*) = COUNT(*) FILTER (WHERE order_status = 'cancelled')
    ORDER BY customer_id ASC
  `,
  normPreservedAndUnordered: `
    SELECT
      'customer_safe_without_active_orders' AS record_kind,
      cu.customer_id AS id,
      cu.name,
      cu.city AS detail
    FROM public.customers cu
    LEFT JOIN public.orders o
      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND o.status <> 'cancelled'
    WHERE cu.org_id = $1 AND o.order_id IS NULL
    UNION ALL
    SELECT
      'product_exists_with_zero_orders' AS record_kind,
      p.product_id AS id,
      p.name,
      c.name AS detail
    FROM public.products p
    INNER JOIN public.categories c
      ON c.org_id = p.org_id AND c.category_id = p.category_id
    LEFT JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    WHERE p.org_id = $1 AND oi.product_id IS NULL
    ORDER BY record_kind, id
  `,
} as const;

// Complete registry of every business-table SQL query executed by this server,
// enabling query-level org_id verification (book lesson 19.12).
export const SERVER_BUSINESS_QUERIES: Record<string, string> = {
  list_orders: LIST_ORDERS_SQL,
  sales_summary_totals: SALES_SUMMARY_TOTALS_SQL,
  sales_summary_month: SALES_SUMMARY_SQL.month,
  sales_summary_product: SALES_SUMMARY_SQL.product,
  sales_summary_customer: SALES_SUMMARY_SQL.customer,
  create_order_lookup_customer: CREATE_ORDER_LOOKUP_CUSTOMER_SQL,
  create_order_lookup_products: CREATE_ORDER_LOOKUP_PRODUCTS_SQL,
  describe_schema_counts: DESCRIBE_SCHEMA_COUNTS_SQL,
  ...Object.fromEntries(
    Object.entries(QUESTION_SPECS).map(([key, spec]) => [`question_${key}`, spec.sql]),
  ),
  ...Object.fromEntries(
    Object.entries(COMPARE_DESIGNS_SQL).map(([key, sql]) => [`compare_${key}`, sql]),
  ),
};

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

function mapConstraintType(
  contype: string,
): "PRIMARY KEY" | "FOREIGN KEY" | "UNIQUE" | "CHECK" | null {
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

function assertDateRangeOrder(dateFrom?: string, dateTo?: string): void {
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new ToolInputError(
      `Invalid date range: dateFrom (${dateFrom}) must be on or before dateTo (${dateTo}).`,
    );
  }
}

export function buildServer(caller: CallerContext): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.1.0" });

  // Tool 1 (Step 06): Paginated, filtered order listing scoped to caller.orgId.
  server.registerTool(
    "list_orders",
    {
      title: "List orders with filters and cursor pagination",
      description:
        "Lists sales orders for the signed-in user's company in reverse chronological order (newest first), with optional filters for date range, customer ID, product SKU, and order status, plus opaque cursor pagination so results stay small enough for model context. Pass `nextCursor` from a previous response as `cursor` to fetch the next page.",
      inputSchema: z.object({
        dateFrom: isoDateSchema
          .optional()
          .describe("Include orders on or after this date (YYYY-MM-DD)."),
        dateTo: isoDateSchema
          .optional()
          .describe("Include orders on or before this date (YYYY-MM-DD)."),
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter to orders placed by a specific customer ID (e.g. CUST-001)."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter to orders containing a specific product SKU (e.g. SKU-101)."),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe("Filter by order status: completed, shipped, pending, or cancelled."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Orders per page (1 to 25; default 10) to keep responses compact."),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe("Opaque cursor returned as `nextCursor` by the previous `list_orders` call."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        orders: z.array(orderSummaryItemSchema),
        returnedCount: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ dateFrom, dateTo, customerId, productId, status, limit, cursor }) => {
      try {
        assertDateRangeOrder(dateFrom, dateTo);
        const decodedCursor = cursor ? decodeOrdersCursor(cursor) : null;

        const page = await forTenant(caller, async (client) => {
          const res = await client.query<{
            order_id: string;
            order_date: string;
            status: OrderStatus;
            customer_id: string;
            customer_name: string;
            line_count: number;
            total_units: number;
            order_total: number;
          }>(LIST_ORDERS_SQL, [
            caller.orgId,
            dateFrom ?? null,
            dateTo ?? null,
            customerId ?? null,
            status ?? null,
            productId ?? null,
            decodedCursor?.d ?? null,
            decodedCursor?.id ?? null,
            limit + 1,
          ]);

          const hasMore = res.rows.length > limit;
          const slice = hasMore ? res.rows.slice(0, limit) : res.rows;
          const orders: OrderSummaryItem[] = slice.map((row) => ({
            orderId: row.order_id,
            orderDate: row.order_date,
            status: row.status,
            customerId: row.customer_id,
            customerName: row.customer_name,
            lineCount: row.line_count,
            totalUnits: row.total_units,
            orderTotal: row.order_total,
          }));
          const last = orders[orders.length - 1];
          const nextCursor = hasMore && last ? encodeOrdersCursor(last.orderDate, last.orderId) : null;
          return { orders, hasMore, nextCursor };
        });

        const text =
          page.orders.length === 0
            ? `No matching orders found for ${caller.orgName}.`
            : `Orders for ${caller.orgName} (showing ${page.orders.length}${page.hasMore ? ", more available" : ""}):\n` +
              page.orders
                .map(
                  (o) =>
                    `- ${o.orderId} | ${o.orderDate} | ${o.status} | ${o.customerName} (${o.customerId}) | ${o.lineCount} line(s), ${o.totalUnits} unit(s) | $${o.orderTotal.toFixed(2)}`,
                )
                .join("\n") +
              (page.nextCursor ? `\n\nNext page cursor: ${page.nextCursor}` : "");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationId: caller.orgId,
            organizationName: caller.orgName,
            orders: page.orders,
            returnedCount: page.orders.length,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: toSafeToolErrorMessage("list_orders", error) }],
        };
      }
    },
  );

  // Tool 2 (Step 06): Compact sales summary grouped by month, product, or customer.
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary by month, product, or customer",
      description:
        "Summarizes sales totals (order count, units sold, and revenue computed from historical order_items.unit_price) for the signed-in user's company, grouped by month, product, or customer. Supports optional date range and status filters and bounds the number of groups returned so responses fit comfortably in model context.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_GROUP_BY)
          .describe("Dimension to summarize by: month, product, or customer."),
        dateFrom: isoDateSchema
          .optional()
          .describe("Include orders on or after this date (YYYY-MM-DD)."),
        dateTo: isoDateSchema
          .optional()
          .describe("Include orders on or before this date (YYYY-MM-DD)."),
        statuses: z
          .array(z.enum(ORDER_STATUSES))
          .min(1)
          .max(4)
          .default(["completed", "shipped"])
          .describe("Order statuses to include (default: completed and shipped)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(12)
          .describe("Maximum number of summary groups to return (1 to 25; default 12)."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        groupBy: z.enum(SUMMARY_GROUP_BY),
        totals: z.object({
          orderCount: z.number().int(),
          unitsSold: z.number().int(),
          totalRevenue: z.number(),
        }),
        rowCount: z.number().int(),
        truncated: z.boolean(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, dateFrom, dateTo, statuses, limit }) => {
      try {
        assertDateRangeOrder(dateFrom, dateTo);
        const uniqueStatuses = Array.from(new Set(statuses));

        const summary = await forTenant(caller, async (client) => {
          const [totalsRes, groupedRes] = await Promise.all([
            client.query<{
              order_count: number;
              units_sold: number;
              total_revenue: number;
            }>(SALES_SUMMARY_TOTALS_SQL, [
              caller.orgId,
              dateFrom ?? null,
              dateTo ?? null,
              uniqueStatuses,
            ]),
            client.query<Record<string, unknown>>(SALES_SUMMARY_SQL[groupBy], [
              caller.orgId,
              dateFrom ?? null,
              dateTo ?? null,
              uniqueStatuses,
              limit + 1,
            ]),
          ]);

          const truncated = groupedRes.rows.length > limit;
          const rows = truncated ? groupedRes.rows.slice(0, limit) : groupedRes.rows;
          const totalsRow = totalsRes.rows[0] ?? {
            order_count: 0,
            units_sold: 0,
            total_revenue: 0,
          };

          return {
            totals: {
              orderCount: totalsRow.order_count,
              unitsSold: totalsRow.units_sold,
              totalRevenue: totalsRow.total_revenue,
            },
            rows,
            truncated,
          };
        });

        const text =
          summary.rows.length === 0
            ? `Sales summary by ${groupBy} (${caller.orgName}): no matching orders.\n${emptyOrgHint(caller)}`
            : `Sales summary by ${groupBy} for ${caller.orgName} — ` +
              `${summary.totals.orderCount} order(s), ${summary.totals.unitsSold} unit(s), $${summary.totals.totalRevenue.toFixed(2)} total:\n` +
              formatRowsAsLines(summary.rows) +
              (summary.truncated ? `\n\n(Showing top ${summary.rows.length} groups; narrow the date range or increase limit up to 25.)` : "");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationId: caller.orgId,
            organizationName: caller.orgName,
            groupBy,
            totals: summary.totals,
            rowCount: summary.rows.length,
            truncated: summary.truncated,
            rows: summary.rows,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: toSafeToolErrorMessage("get_sales_summary", error) }],
        };
      }
    },
  );

  // Tool 3 (Step 06): Strictly validated, transactional write tool.
  // Inserts public.orders and public.order_items in a single tenant-scoped
  // transaction and copies each product's current catalog_price into unit_price.
  server.registerTool(
    "create_order",
    {
      title: "Create a new sales order",
      description:
        "Creates a new order and its line items in a single atomic database transaction for the signed-in user's company. Automatically looks up each product's current catalog_price and copies it into order_items.unit_price so future catalog changes never alter this invoice. Returns clear, recoverable errors if validation fails or if a customer or product is not found.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1, "customerId is required.")
          .max(64, "customerId must be 64 characters or fewer.")
          .describe("Existing customer ID in the caller's company (e.g. CUST-001)."),
        orderDate: isoDateSchema
          .optional()
          .describe("Order date in YYYY-MM-DD format (defaults to today's UTC date)."),
        status: z
          .enum(CREATE_ORDER_STATUSES)
          .default("pending")
          .describe("Initial order status: pending (default), completed, or shipped."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .trim()
                .min(1, "productId is required.")
                .max(64, "productId must be 64 characters or fewer.")
                .describe("Existing product SKU in the caller's company (e.g. SKU-101)."),
              quantity: z
                .number()
                .int("quantity must be a whole number.")
                .min(1, "quantity must be at least 1.")
                .max(10_000, "quantity must be 10,000 or fewer.")
                .describe("Positive whole number of units ordered."),
            }),
          )
          .min(1, "At least one order item is required.")
          .max(25, "An order may contain at most 25 line items.")
          .describe("Line items to include in the order (distinct productId per line)."),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        orderId: z.string(),
        orderDate: z.string(),
        status: z.enum(CREATE_ORDER_STATUSES),
        customerId: z.string(),
        customerName: z.string(),
        items: z.array(createdOrderLineSchema),
        orderTotal: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      try {
        const seenProducts = new Set<string>();
        for (const item of items) {
          if (seenProducts.has(item.productId)) {
            throw new ToolInputError(
              "Duplicate productId in items. Combine quantities so each product appears once per order.",
            );
          }
          seenProducts.add(item.productId);
        }

        const effectiveOrderDate = orderDate ?? todayUtcIsoDate();
        const requestedProductIds = items.map((item) => item.productId);

        const created = await forTenant(caller, async (client) => {
          // 1) Verify the customer belongs to caller.orgId. Missing and other-company
          //    customers produce the exact same error message (book lesson 19.10).
          const customerRes = await client.query<{ customer_id: string; name: string }>(
            CREATE_ORDER_LOOKUP_CUSTOMER_SQL,
            [caller.orgId, customerId],
          );
          const customer = customerRes.rows[0];
          if (!customer) {
            throw new ToolInputError(NOT_FOUND_CUSTOMER_MESSAGE);
          }

          // 2) Verify all products belong to caller.orgId and read current catalog_price.
          const productsRes = await client.query<{
            product_id: string;
            name: string;
            catalog_price: number;
          }>(CREATE_ORDER_LOOKUP_PRODUCTS_SQL, [caller.orgId, requestedProductIds]);

          if (productsRes.rows.length !== requestedProductIds.length) {
            throw new ToolInputError(NOT_FOUND_PRODUCTS_MESSAGE);
          }

          const productMap = new Map(productsRes.rows.map((p) => [p.product_id, p]));

          // 3) Insert the order header and all line items inside the same transaction.
          const year = effectiveOrderDate.slice(0, 4);
          const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
          const orderId = `ORD-${year}-${suffix}`;

          await client.query(CREATE_ORDER_INSERT_ORDER_SQL, [
            caller.orgId,
            orderId,
            customer.customer_id,
            effectiveOrderDate,
            status,
          ]);

          const createdItems: z.infer<typeof createdOrderLineSchema>[] = [];
          let totalCents = 0;

          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const product = productMap.get(item.productId);
            if (!product) {
              throw new ToolInputError(NOT_FOUND_PRODUCTS_MESSAGE);
            }
            const lineNumber = i + 1;
            // Deliberate copy on purpose: snapshot current catalog_price into unit_price.
            const unitPrice = Number(product.catalog_price);
            await client.query(CREATE_ORDER_INSERT_ITEM_SQL, [
              caller.orgId,
              orderId,
              lineNumber,
              product.product_id,
              item.quantity,
              unitPrice,
            ]);
            const lineCents = Math.round(unitPrice * 100) * item.quantity;
            totalCents += lineCents;
            createdItems.push({
              lineNumber,
              productId: product.product_id,
              productName: product.name,
              quantity: item.quantity,
              unitPrice,
              lineTotal: Number((lineCents / 100).toFixed(2)),
            });
          }

          return {
            orderId,
            orderDate: effectiveOrderDate,
            status,
            customerId: customer.customer_id,
            customerName: customer.name,
            items: createdItems,
            orderTotal: Number((totalCents / 100).toFixed(2)),
          };
        });

        const text =
          `Created order ${created.orderId} for ${created.customerName} (${created.customerId}) on ${created.orderDate} [${created.status}] — Total: $${created.orderTotal.toFixed(2)}\n` +
          created.items
            .map(
              (line) =>
                `- #${line.lineNumber} ${line.productId} (${line.productName}): ${line.quantity} x $${line.unitPrice.toFixed(2)} = $${line.lineTotal.toFixed(2)}`,
            )
            .join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationId: caller.orgId,
            organizationName: caller.orgName,
            ...created,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: toSafeToolErrorMessage("create_order", error) }],
        };
      }
    },
  );

  // Tool 4 (preserved from Step 05, now running through Hyperdrive + forTenant):
  // Describe the database schema (tables, columns, keys, constraints, and row counts).
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspects the Neon Postgres sales database and returns its tables, columns, primary keys, foreign keys, unique/check constraints, and row counts for the signed-in user's company. Use this tool when the user asks how the database is structured, what tables or keys exist, or why the schema is normalized to 3NF.",
      inputSchema: z.object({
        includeStaging: z
          .boolean()
          .default(true)
          .describe(
            "When true (default), includes the unnormalized staging tables (flat_sales, sales_1nf, orders_2nf, order_lines_2nf) alongside the normalized public 3NF tables.",
          ),
      }),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        tables: z.array(schemaTableSchema),
        designNotes: z.array(z.string()),
        seedHint: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeStaging }) => {
      try {
        const result = await forTenant(caller, async (client) => {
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
            client.query<{ table_key: string; row_count: number }>(DESCRIBE_SCHEMA_COUNTS_SQL, [
              caller.orgId,
            ]),
          ]);
          const countMap = new Map(countRes.rows.map((r) => [r.table_key, r.row_count]));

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
            "Every business table includes org_id in its PRIMARY KEY and FOREIGN KEYs and enforces ENABLE + FORCE ROW LEVEL SECURITY.",
            "Every tool runs inside forTenant(ctx, fn), setting app.tenant_id transaction-locally via set_config('app.tenant_id', $1, true) over Cloudflare Hyperdrive with query caching disabled.",
            "public.order_items.unit_price is a deliberate copy of the sale price at order time, separate from public.products.catalog_price, so catalog price updates never rewrite historical invoices.",
          ];

          const seedHint = totalPublicRows === 0 ? emptyOrgHint(caller) : null;
          return { tables, designNotes, seedHint };
        });

        const summaryLines = result.tables.map((t) => {
          const pk = t.constraints.find((c) => c.type === "PRIMARY KEY")?.definition ?? "none";
          const fks = t.constraints.filter((c) => c.type === "FOREIGN KEY").map((c) => c.definition);
          const countPart =
            t.companyRowCount !== null ? ` — ${t.companyRowCount} row(s) for ${caller.orgName}` : "";
          return (
            `- ${t.schema}.${t.table} (${t.columns.length} columns${countPart})\n` +
            `  PK: ${pk}` +
            (fks.length > 0 ? `\n  FK: ${fks.join("; ")}` : "")
          );
        });

        const text =
          `Sales database schema for ${caller.orgName} (${result.tables.length} tables):\n` +
          summaryLines.join("\n") +
          "\n\nDesign notes:\n" +
          result.designNotes.map((n) => `- ${n}`).join("\n") +
          (result.seedHint ? `\n\nNote: ${result.seedHint}` : "");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            organizationId: caller.orgId,
            organizationName: caller.orgName,
            tables: result.tables,
            designNotes: result.designNotes,
            seedHint: result.seedHint,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: toSafeToolErrorMessage("describe_schema", error) }],
        };
      }
    },
  );

  // Tool 5 (preserved from Step 05, now running through Hyperdrive + forTenant):
  // Answer one of ten fixed, parameterized business questions scoped to caller.orgId.
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Runs one of ten pre-written, parameterized read-only SQL queries against the normalized 3NF sales tables for the signed-in user's company. Never accepts raw SQL. Use this tool for business metrics such as monthly revenue, top products, best customers, revenue by category or city, order status breakdown, catalog price-change impact, average order value, customers without completed orders, or products never ordered.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Which fixed business question to answer: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, order_status_summary, price_change_impact, average_order_value, customers_without_completed_orders, or products_never_ordered.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum number of ranked rows to return (1 to 25; default 10)."),
      }),
      outputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS),
        title: z.string(),
        organizationId: z.string(),
        organizationName: z.string(),
        rowCount: z.number().int(),
        rows: z.array(z.record(z.string(), z.unknown())),
        note: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const spec = QUESTION_SPECS[question];
      try {
        const rows = await forTenant(caller, async (client) => {
          const params = spec.usesLimit ? [caller.orgId, limit] : [caller.orgId];
          const res = await client.query<Record<string, unknown>>(spec.sql, params);
          return res.rows;
        });

        const text =
          rows.length === 0
            ? `${spec.title} (${caller.orgName}): 0 rows returned.\n${spec.note}\n${emptyOrgHint(caller)}`
            : `${spec.title} (${caller.orgName}, ${rows.length} row(s)):\n` +
              formatRowsAsLines(rows) +
              `\n\nNote: ${spec.note}`;

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            question,
            title: spec.title,
            organizationId: caller.orgId,
            organizationName: caller.orgName,
            rowCount: rows.length,
            rows,
            note: spec.note,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            { type: "text", text: toSafeToolErrorMessage("answer_business_question", error) },
          ],
        };
      }
    },
  );

  // Tool 6 (preserved from Step 05, now running through Hyperdrive + forTenant):
  // Compare the unnormalized flat spreadsheet against the normalized 3NF schema.
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs. 3NF schema",
      description:
        "Runs the same analysis against staging.flat_sales and the normalized 3NF public tables for the signed-in user's company, showing concrete anomalies caused by the flat design (conflicting customer cities, repeating multi-product cells, split renamed products, catalog price drift, and insert/delete anomalies). Use this tool when the user asks why normalization matters or why the old spreadsheet gave contradictory answers.",
      inputSchema: z.object({
        comparison: z
          .enum(COMPARISON_MODES)
          .default("all")
          .describe(
            "Which anomaly comparison to run: customer_cities, product_revenue, catalog_price_drift, deleted_order_impact, or all (default).",
          ),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISON_MODES),
        organizationId: z.string(),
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      try {
        const { hasData, findings } = await forTenant(caller, async (client) => {
          const existsRes = await client.query<{ flat_count: number; norm_count: number }>(
            COMPARE_DESIGNS_SQL.exists,
            [caller.orgId],
          );
          const flatCount = existsRes.rows[0]?.flat_count ?? 0;
          const normCount = existsRes.rows[0]?.norm_count ?? 0;
          if (flatCount === 0 && normCount === 0) {
            return { hasData: false, findings: [] };
          }

          const out: Array<{
            topic: string;
            anomalyType: string;
            flatResult: Record<string, unknown>[];
            normalizedResult: Record<string, unknown>[];
            explanation: string;
          }> = [];

          const wantCities = comparison === "customer_cities" || comparison === "all";
          const wantProducts = comparison === "product_revenue" || comparison === "all";
          const wantPrices = comparison === "catalog_price_drift" || comparison === "all";
          const wantDeleted = comparison === "deleted_order_impact" || comparison === "all";

          const emptyRows = Promise.resolve({ rows: [] as Record<string, unknown>[] });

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
              ? client.query<Record<string, unknown>>(COMPARE_DESIGNS_SQL.flatCities, [
                  caller.orgId,
                ])
              : emptyRows,
            wantCities
              ? client.query<Record<string, unknown>>(COMPARE_DESIGNS_SQL.normCities, [
                  caller.orgId,
                ])
              : emptyRows,
            wantProducts
              ? client.query<Record<string, unknown>>(COMPARE_DESIGNS_SQL.flatBadRows, [
                  caller.orgId,
                ])
              : emptyRows,
            wantProducts
              ? client.query<Record<string, unknown>>(COMPARE_DESIGNS_SQL.normProducts, [
                  caller.orgId,
                ])
              : emptyRows,
            wantPrices
              ? client.query<Record<string, unknown>>(COMPARE_DESIGNS_SQL.flatPriceDrift, [
                  caller.orgId,
                ])
              : emptyRows,
            wantPrices
              ? client.query<Record<string, unknown>>(COMPARE_DESIGNS_SQL.normPriceHistory, [
                  caller.orgId,
                ])
              : emptyRows,
            wantDeleted
              ? client.query<Record<string, unknown>>(COMPARE_DESIGNS_SQL.flatAtRiskCustomers, [
                  caller.orgId,
                ])
              : emptyRows,
            wantDeleted
              ? client.query<Record<string, unknown>>(
                  COMPARE_DESIGNS_SQL.normPreservedAndUnordered,
                  [caller.orgId],
                )
              : emptyRows,
          ]);

          if (wantCities) {
            out.push({
              topic: "customer_cities",
              anomalyType: "Update anomaly (3NF violation)",
              flatResult: flatCities.rows,
              normalizedResult: normCities.rows,
              explanation:
                "Because staging.flat_sales repeats customer_city on every order line, updating a customer's city on newer orders leaves older rows with the old city. In 3NF, city is stored once in public.customers, so every report agrees on one authoritative city.",
            });
          }

          if (wantProducts) {
            out.push({
              topic: "product_revenue",
              anomalyType: "1NF repeating-group violation + 3NF product-name update anomaly",
              flatResult: flatBadRows.rows,
              normalizedResult: normProducts.rows,
              explanation:
                "In staging.flat_sales, comma-separated product cells create bogus bundled products and misattribute revenue/units, while renaming SKU-102 mid-year splits one SKU into two product names. In 3NF, every line item references one atomic product_id with one canonical name in public.products.",
            });
          }

          if (wantPrices) {
            out.push({
              topic: "catalog_price_drift",
              anomalyType: "Deliberate copy on purpose (historical unit_price vs. catalog_price)",
              flatResult: flatPriceDrift.rows,
              normalizedResult: normPriceHistory.rows,
              explanation:
                "staging.flat_sales has no authoritative current catalog price separate from historical sale prices. In 3NF, public.products.catalog_price stores today's price while public.order_items.unit_price keeps a deliberate copy of the price at sale time so past revenue never drifts.",
            });
          }

          if (wantDeleted) {
            out.push({
              topic: "deleted_order_impact",
              anomalyType: "Delete anomaly & insert anomaly (2NF/3NF violation)",
              flatResult: flatAtRiskCustomers.rows,
              normalizedResult: normPreservedAndUnordered.rows,
              explanation:
                "Deleting cancelled orders in staging.flat_sales permanently erases Harbor Books's email and city (delete anomaly), and you cannot add a new product without faking an order (insert anomaly). In 3NF, customers and products live in their own tables independent of orders.",
            });
          }

          return { hasData: true, findings: out };
        });

        if (!hasData) {
          return {
            content: [{ type: "text", text: emptyOrgHint(caller) }],
            structuredContent: {
              comparison,
              organizationId: caller.orgId,
              organizationName: caller.orgName,
              hasData: false,
              findings: [],
            },
          };
        }

        const text = findings
          .map(
            (f) =>
              `### ${f.topic} (${f.anomalyType})\n` +
              `${f.explanation}\n` +
              `Flat table (${f.flatResult.length} row(s)):\n${formatRowsAsLines(f.flatResult) || "- none"}\n` +
              `Normalized 3NF (${f.normalizedResult.length} row(s)):\n${formatRowsAsLines(f.normalizedResult) || "- none"}`,
          )
          .join("\n\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            comparison,
            organizationId: caller.orgId,
            organizationName: caller.orgName,
            hasData: true,
            findings,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: toSafeToolErrorMessage("compare_designs", error) }],
        };
      }
    },
  );

  // Tool 7 (admin-only, preserved from Step 04): demonstrates live D1 role enforcement.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "Lists all members and their roles in the signed-in user's current company (from the D1 auth database). Restricted to company admins; regular members receive a 403 Forbidden error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        members: z.array(companyMemberSchema),
        total: z.number().int(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!isCompanyAdmin(caller.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: only company admins can list company members. Your current role in ${caller.orgName} is "${caller.role}".`,
            },
          ],
        };
      }

      const result = await env.AUTH_DB.prepare(
        `SELECT m."userId" AS userId, u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS createdAt
         FROM "member" m
         INNER JOIN "user" u ON u."id" = m."userId"
         WHERE m."organizationId" = ?
         ORDER BY m."createdAt" ASC, m."userId" ASC`,
      )
        .bind(caller.orgId)
        .all<MemberRow>();

      const members: CompanyMember[] = (result.results ?? []).map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        role: row.role,
        joinedAt: formatIsoTimestamp(row.createdAt),
      }));

      const text =
        members.length === 0
          ? `No members found in ${caller.orgName}.`
          : `Members of ${caller.orgName} (${members.length}):\n` +
            members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          members,
          total: members.length,
        },
      };
    },
  );

  return server;
}

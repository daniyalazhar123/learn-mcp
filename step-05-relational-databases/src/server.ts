import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { Client } from "pg";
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

type CompanyMember = z.infer<typeof companyMemberSchema>;
type SchemaTable = z.infer<typeof schemaTableSchema>;

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
}

interface WorkerEnvWithDb {
  AUTH_DB: D1Database;
  DATABASE_URL?: string;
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

function getDatabaseUrl(): string {
  const workerEnv = env as unknown as WorkerEnvWithDb;
  const connectionString = workerEnv.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not configured. Set it in .dev.vars locally or via `npx wrangler secret put DATABASE_URL`.",
    );
  }
  return connectionString;
}

// Opens a short-lived node-postgres Client to Neon for the current Worker request.
// Always attaches an 'error' listener so a dropped socket logs cleanly instead of
// crashing the request as an unhandled error, and closes the connection in finally.
// Step 6 replaces direct connections with Cloudflare Hyperdrive.
export async function withPgClient<T>(
  fn: (client: Client) => Promise<T>,
  connectionStringOverride?: string,
): Promise<T> {
  const connectionString = connectionStringOverride ?? getDatabaseUrl();
  const client = new Client({ connectionString });
  let ending = false;
  client.on("error", (err) => {
    // Ignore expected socket-close notices emitted while client.end() tears down
    // the TLS stream in Cloudflare Workers; log all unexpected connection drops.
    if (ending) return;
    console.error("Postgres client error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    ending = true;
    await client.end().catch(() => {});
  }
}

function emptyOrgHint(caller: CallerContext): string {
  return (
    `No sales rows were found for company "${caller.orgName}" (${caller.orgId}). ` +
    `Run \`npm run db:seed -- ${caller.orgId}\` to copy the Stockroom demo sales dataset into your company.`
  );
}

interface QuestionSpec {
  title: string;
  sql: string;
  usesLimit: boolean;
  note: string;
}

// Fixed, parameterized SQL queries for the 10 named business questions.
// Every query filters strictly by org_id = $1 (from the verified caller context)
// so the model can never execute arbitrary SQL or read another company's rows.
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

export function buildServer(caller: CallerContext): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "0.1.0" });

  // Tool 1: Describe the database schema (tables, columns, keys, constraints, and row counts).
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ includeStaging }) => {
      try {
        const result = await withPgClient(async (client) => {
          const schemas = includeStaging ? ["public", "staging"] : ["public"];

          // Pipeline all four independent metadata/count queries on the same Client
          // so they complete in a single network round-trip to Neon.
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
            // Fixed per-table row count queries scoped strictly to caller.orgId.
            client.query<{ table_key: string; row_count: number }>(
              `SELECT 'public.customers' AS table_key, COUNT(*)::int AS row_count FROM public.customers WHERE org_id = $1
               UNION ALL SELECT 'public.categories', COUNT(*)::int FROM public.categories WHERE org_id = $1
               UNION ALL SELECT 'public.products', COUNT(*)::int FROM public.products WHERE org_id = $1
               UNION ALL SELECT 'public.orders', COUNT(*)::int FROM public.orders WHERE org_id = $1
               UNION ALL SELECT 'public.order_items', COUNT(*)::int FROM public.order_items WHERE org_id = $1
               UNION ALL SELECT 'staging.flat_sales', COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1`,
              [caller.orgId],
            ),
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
            "Every normalized table in public includes org_id in its PRIMARY KEY and in every FOREIGN KEY so no company can reference another company's rows.",
            "public.order_items.unit_price is a deliberate copy of the sale price at order time, separate from public.products.catalog_price, so catalog price updates never rewrite historical invoices.",
            "staging.flat_sales holds the unnormalized source spreadsheet (with repeating groups and update/insert/delete anomalies), while staging.sales_1nf, staging.orders_2nf, and staging.order_lines_2nf show the intermediate 1NF and 2NF steps.",
          ];

          const seedHint = totalPublicRows === 0 ? emptyOrgHint(caller) : null;
          return { tables, designNotes, seedHint };
        });

        const summaryLines = result.tables.map((t) => {
          const pk = t.constraints.find((c) => c.type === "PRIMARY KEY")?.definition ?? "none";
          const fks = t.constraints.filter((c) => c.type === "FOREIGN KEY").map((c) => c.definition);
          const countPart = t.companyRowCount !== null ? ` — ${t.companyRowCount} row(s) for ${caller.orgName}` : "";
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
          content: [
            {
              type: "text",
              text: `Could not inspect schema: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    },
  );

  // Tool 2: Answer one of ten fixed, parameterized business questions scoped to caller.orgId.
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ question, limit }) => {
      const spec = QUESTION_SPECS[question];
      try {
        const rows = await withPgClient(async (client) => {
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
            {
              type: "text",
              text: `Could not run business question "${question}": ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    },
  );

  // Tool 3: Compare the unnormalized flat spreadsheet against the normalized 3NF schema.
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ comparison }) => {
      try {
        const { hasData, findings } = await withPgClient(async (client) => {
          const existsRes = await client.query<{ flat_count: number; norm_count: number }>(
            `SELECT
               (SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_count,
               (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS norm_count`,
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

          // Pipeline all selected comparison queries on the single Client connection
          // so even comparison="all" completes in one round-trip to Neon.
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
              ? client.query<Record<string, unknown>>(
                  `SELECT
                     customer_id,
                     MIN(customer_name) AS customer_name,
                     ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_in_flat_table,
                     COUNT(DISTINCT customer_city)::int AS distinct_city_count,
                     COUNT(*)::int AS total_rows
                   FROM staging.flat_sales
                   WHERE org_id = $1
                   GROUP BY customer_id
                   HAVING COUNT(DISTINCT customer_city) > 1
                   ORDER BY customer_id ASC`,
                  [caller.orgId],
                )
              : emptyRows,
            wantCities
              ? client.query<Record<string, unknown>>(
                  `SELECT c.customer_id, c.name AS customer_name, c.city AS authoritative_city
                   FROM public.customers c
                   WHERE c.org_id = $1
                     AND c.customer_id IN (
                       SELECT f.customer_id
                       FROM staging.flat_sales f
                       WHERE f.org_id = $1
                       GROUP BY f.customer_id
                       HAVING COUNT(DISTINCT f.customer_city) > 1
                     )
                   ORDER BY c.customer_id ASC`,
                  [caller.orgId],
                )
              : emptyRows,
            wantProducts
              ? client.query<Record<string, unknown>>(
                  `SELECT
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
                   ORDER BY product_sku ASC, product_name ASC`,
                  [caller.orgId],
                )
              : emptyRows,
            wantProducts
              ? client.query<Record<string, unknown>>(
                  `SELECT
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
                   ORDER BY p.product_id ASC`,
                  [caller.orgId],
                )
              : emptyRows,
            wantPrices
              ? client.query<Record<string, unknown>>(
                  `SELECT
                     product_sku,
                     ARRAY_AGG(DISTINCT unit_price::float8 ORDER BY unit_price::float8) AS unit_prices_in_flat_table,
                     COUNT(DISTINCT unit_price)::int AS distinct_price_count
                   FROM staging.flat_sales
                   WHERE org_id = $1 AND position(',' IN product_sku) = 0
                   GROUP BY product_sku
                   HAVING COUNT(DISTINCT unit_price) > 1
                   ORDER BY product_sku ASC`,
                  [caller.orgId],
                )
              : emptyRows,
            wantPrices
              ? client.query<Record<string, unknown>>(
                  `SELECT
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
                   ORDER BY p.product_id ASC`,
                  [caller.orgId],
                )
              : emptyRows,
            wantDeleted
              ? client.query<Record<string, unknown>>(
                  `SELECT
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
                   ORDER BY customer_id ASC`,
                  [caller.orgId],
                )
              : emptyRows,
            wantDeleted
              ? client.query<Record<string, unknown>>(
                  `SELECT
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
                   ORDER BY record_kind, id`,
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
          content: [
            {
              type: "text",
              text: `Could not compare designs: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    },
  );

  // Admin-only tool kept from Step 04: demonstrates server-side role enforcement
  // using the live membership role looked up in D1 (AUTH_DB) on this request.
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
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

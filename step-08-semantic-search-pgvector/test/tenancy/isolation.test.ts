import { applyD1Migrations, env, SELF, type D1Migration } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  forTenant,
  setSqlDriverForTesting,
  tenantKey,
  withHyperdriveClient,
  type ManagedSqlClient,
  type SqlQueryResult,
  type TenantContext,
  type TenantDatabaseBinding,
} from "../../src/server";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      TEST_HAS_REAL_POSTGRES: string;
      TEST_SHARED_OWNER_DATABASE_URL: string;
      TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
    }
  }
}

// ============================================================================
// Dual-Database RLS-Enforcing Test Backend (used when .dev.vars has no real
// Neon URLs yet). When TEST_HAS_REAL_POSTGRES === "1", all tests automatically
// execute against the real Neon shared + enterprise databases via Hyperdrive.
// ============================================================================

interface CustomerRecord {
  org_id: string;
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface CategoryRecord {
  org_id: string;
  category_id: string;
  name: string;
  tax_rate: number;
}

interface ProductRecord {
  org_id: string;
  product_id: string;
  category_id: string;
  name: string;
  catalog_price: number;
  description: string;
  description_embedding: number[] | null;
}

interface PolicyDocumentRecord {
  org_id: string;
  document_id: string;
  title: string;
  source: string;
  created_at: string;
  updated_at: string;
}

interface PolicyPassageRecord {
  org_id: string;
  document_id: string;
  line: number;
  content: string;
  embedding: number[];
  created_at: string;
}

interface OrderRecord {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: "completed" | "shipped" | "pending" | "cancelled";
}

interface OrderItemRecord {
  org_id: string;
  order_id: string;
  line_number: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface CompanySettingsRecord {
  org_id: string;
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
  updated_at: string;
}

interface InMemoryDatabase {
  customers: CustomerRecord[];
  categories: CategoryRecord[];
  products: ProductRecord[];
  orders: OrderRecord[];
  order_items: OrderItemRecord[];
  company_settings: CompanySettingsRecord[];
  policy_documents: PolicyDocumentRecord[];
  policy_passages: PolicyPassageRecord[];
}

function createEmptyDb(): InMemoryDatabase {
  return {
    customers: [],
    categories: [],
    products: [],
    orders: [],
    order_items: [],
    company_settings: [],
    policy_documents: [],
    policy_passages: [],
  };
}

function parsePgVectorLiteral(raw: unknown): number[] {
  if (Array.isArray(raw)) return raw.map(Number);
  if (typeof raw !== "string") throw new Error("Invalid vector literal");
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error("Vector literal must be enclosed in [...]");
  }
  return trimmed
    .slice(1, -1)
    .split(",")
    .map((part) => Number(part.trim()));
}

function vectorCosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 1;
  return 1 - dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const routedBindingsLog: Array<{ binding: TenantDatabaseBinding; tenantId: string | null }> = [];
const mockDatabases: Record<TenantDatabaseBinding, InMemoryDatabase> = {
  HYPERDRIVE_SHARED: createEmptyDb(),
  HYPERDRIVE_ENTERPRISE: createEmptyDb(),
};

function createRlsTestDriver() {
  return async (
    _connectionString: string,
    bindingName: TenantDatabaseBinding,
  ): Promise<ManagedSqlClient> => {
    const db = mockDatabases[bindingName];
    let inTx = false;
    let tenantId: string | null = null;

    // Mimics PostgreSQL FORCE ROW LEVEL SECURITY USING policy:
    // returns ZERO rows if app.tenant_id is unset (fail closed).
    const rlsFilter = <T extends { org_id: string }>(rows: T[]): T[] => {
      if (!tenantId) return [];
      return rows.filter((row) => row.org_id === tenantId);
    };

    // Mimics PostgreSQL FORCE ROW LEVEL SECURITY WITH CHECK policy.
    const assertRlsWrite = (rowOrgId: string) => {
      if (!tenantId || rowOrgId !== tenantId) {
        const err = new Error(
          `new row violates row-level security policy (code 42501)`,
        ) as Error & { code: string };
        err.code = "42501";
        throw err;
      }
    };

    return {
      async query<R extends Record<string, unknown> = Record<string, unknown>>(
        rawSql: string,
        values: unknown[] = [],
      ): Promise<SqlQueryResult<R>> {
        const sql = rawSql.replace(/\s+/g, " ").trim();
        const upper = sql.toUpperCase();

        if (upper === "BEGIN") {
          inTx = true;
          return { rows: [], rowCount: 0 };
        }
        if (upper === "COMMIT" || upper === "ROLLBACK") {
          inTx = false;
          tenantId = null;
          return { rows: [], rowCount: 0 };
        }
        if (upper.startsWith("SELECT SET_CONFIG('APP.TENANT_ID'")) {
          tenantId = typeof values[0] === "string" ? values[0] : null;
          routedBindingsLog.push({ binding: bindingName, tenantId });
          return { rows: [{ set_config: tenantId } as unknown as R], rowCount: 1 };
        }

        // Planted-bug / direct RLS check query: SELECT order_id, org_id FROM public.orders (no WHERE)
        if (
          upper === "SELECT ORDER_ID, ORG_ID FROM PUBLIC.ORDERS ORDER BY ORDER_ID ASC" ||
          upper === "SELECT ORDER_ID FROM PUBLIC.ORDERS"
        ) {
          const visible = rlsFilter(db.orders)
            .slice()
            .sort((a, b) => a.order_id.localeCompare(b.order_id))
            .map((o) => ({ order_id: o.order_id, org_id: o.org_id }));
          return { rows: visible as unknown as R[], rowCount: visible.length };
        }

        // Company settings SELECT
        if (upper.includes("FROM PUBLIC.COMPANY_SETTINGS")) {
          const rows = rlsFilter(db.company_settings)
            .filter((s) => (values[0] ? s.org_id === values[0] : true))
            .map((s) => ({ ...s }));
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // Company settings UPSERT
        if (upper.startsWith("INSERT INTO PUBLIC.COMPANY_SETTINGS")) {
          const [orgId, currency, fiscalMonth, threshold] = values as [
            string,
            string,
            number,
            number,
          ];
          assertRlsWrite(orgId);
          const now = new Date().toISOString();
          const existing = db.company_settings.find((s) => s.org_id === orgId);
          if (existing) {
            existing.currency = currency;
            existing.fiscal_year_start_month = fiscalMonth;
            existing.sales_threshold = threshold;
            existing.updated_at = now;
            return { rows: [{ ...existing } as unknown as R], rowCount: 1 };
          }
          const created: CompanySettingsRecord = {
            org_id: orgId,
            currency,
            fiscal_year_start_month: fiscalMonth,
            sales_threshold: threshold,
            updated_at: now,
          };
          db.company_settings.push(created);
          return { rows: [{ ...created } as unknown as R], rowCount: 1 };
        }

        // Customer lookup for create_order
        if (upper.includes("FROM PUBLIC.CUSTOMERS") && upper.includes("CUSTOMER_ID = $2")) {
          const [orgId, customerId] = values as [string, string];
          const rows = rlsFilter(db.customers).filter(
            (c) => c.org_id === orgId && c.customer_id === customerId,
          );
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // Products lookup for create_order
        if (upper.includes("FROM PUBLIC.PRODUCTS") && upper.includes("ANY($2::TEXT[])")) {
          const [orgId, skus] = values as [string, string[]];
          const skuSet = new Set(skus);
          const rows = rlsFilter(db.products).filter(
            (p) => p.org_id === orgId && skuSet.has(p.product_id),
          );
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // INSERT INTO public.orders
        if (upper.startsWith("INSERT INTO PUBLIC.ORDERS")) {
          const [orgId, orderId, customerId, orderDate, status] = values as [
            string,
            string,
            string,
            string,
            OrderRecord["status"],
          ];
          assertRlsWrite(orgId);
          const hasCustomer = rlsFilter(db.customers).some(
            (c) => c.org_id === orgId && c.customer_id === customerId,
          );
          if (!hasCustomer) {
            const err = new Error("foreign key violation") as Error & { code: string };
            err.code = "23503";
            throw err;
          }
          db.orders.push({
            org_id: orgId,
            order_id: orderId,
            customer_id: customerId,
            order_date: orderDate,
            status,
          });
          return { rows: [], rowCount: 1 };
        }

        // INSERT INTO public.order_items
        if (upper.startsWith("INSERT INTO PUBLIC.ORDER_ITEMS")) {
          const [orgId, orderId, lineNumber, productId, quantity, unitPrice] = values as [
            string,
            string,
            number,
            string,
            number,
            number,
          ];
          assertRlsWrite(orgId);
          db.order_items.push({
            org_id: orgId,
            order_id: orderId,
            line_number: lineNumber,
            product_id: productId,
            quantity,
            unit_price: unitPrice,
          });
          return { rows: [], rowCount: 1 };
        }

        // Single order header lookup (fetchOrderDetail)
        if (
          upper.includes("FROM PUBLIC.ORDERS O") &&
          upper.includes("WHERE O.ORG_ID = $1 AND O.ORDER_ID = $2")
        ) {
          const [orgId, orderId] = values as [string, string];
          const order = rlsFilter(db.orders).find(
            (o) => o.org_id === orgId && o.order_id === orderId,
          );
          if (!order) return { rows: [], rowCount: 0 };
          const customer = rlsFilter(db.customers).find(
            (c) => c.org_id === orgId && c.customer_id === order.customer_id,
          );
          if (!customer) return { rows: [], rowCount: 0 };
          return {
            rows: [
              {
                order_id: order.order_id,
                order_date: order.order_date,
                status: order.status,
                customer_id: customer.customer_id,
                customer_name: customer.name,
                customer_email: customer.email,
                customer_city: customer.city,
              } as unknown as R,
            ],
            rowCount: 1,
          };
        }

        // Order items lookup (fetchOrderDetail)
        if (
          upper.includes("FROM PUBLIC.ORDER_ITEMS OI") &&
          upper.includes("WHERE OI.ORG_ID = $1 AND OI.ORDER_ID = $2")
        ) {
          const [orgId, orderId] = values as [string, string];
          const visibleProducts = rlsFilter(db.products);
          const items = rlsFilter(db.order_items)
            .filter((oi) => oi.org_id === orgId && oi.order_id === orderId)
            .sort((a, b) => a.line_number - b.line_number)
            .map((oi) => {
              const prod = visibleProducts.find((p) => p.product_id === oi.product_id);
              return {
                line_number: oi.line_number,
                product_id: oi.product_id,
                product_name: prod?.name ?? oi.product_id,
                quantity: oi.quantity,
                unit_price: oi.unit_price,
                line_total: Math.round(oi.quantity * oi.unit_price * 100) / 100,
              };
            });
          return { rows: items as unknown as R[], rowCount: items.length };
        }

        // Resource list of orders
        if (
          upper.includes("SELECT ORDER_ID, ORDER_DATE, STATUS FROM PUBLIC.ORDERS WHERE ORG_ID = $1")
        ) {
          const [orgId] = values as [string];
          const rows = rlsFilter(db.orders)
            .filter((o) => o.org_id === orgId)
            .sort(
              (a, b) =>
                b.order_date.localeCompare(a.order_date) || b.order_id.localeCompare(a.order_id),
            )
            .slice(0, 25);
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // list_orders paginated query
        if (
          upper.includes("FROM PUBLIC.ORDERS O INNER JOIN PUBLIC.CUSTOMERS CU") &&
          upper.includes("LEFT JOIN PUBLIC.ORDER_ITEMS OI")
        ) {
          const orgId = values[0] as string;
          const limitVal = Number(values[values.length - 1] ?? 11);
          const visibleOrders = rlsFilter(db.orders).filter((o) => o.org_id === orgId);
          const visibleCustomers = rlsFilter(db.customers);
          const visibleItems = rlsFilter(db.order_items);

          let filtered = visibleOrders.slice();
          // Apply optional filters by inspecting SQL clauses
          let paramIdx = 1;
          if (upper.includes("O.STATUS = $")) {
            const st = values[paramIdx++] as string;
            filtered = filtered.filter((o) => o.status === st);
          }
          if (upper.includes("O.CUSTOMER_ID = $")) {
            const cid = values[paramIdx++] as string;
            filtered = filtered.filter((o) => o.customer_id === cid);
          }
          if (upper.includes("O.ORDER_DATE >= $")) {
            const df = values[paramIdx++] as string;
            filtered = filtered.filter((o) => o.order_date >= df);
          }
          if (upper.includes("O.ORDER_DATE <= $")) {
            const dt = values[paramIdx++] as string;
            filtered = filtered.filter((o) => o.order_date <= dt);
          }
          if (upper.includes("OI_FILTER.PRODUCT_ID = $")) {
            const pid = values[paramIdx++] as string;
            filtered = filtered.filter((o) =>
              visibleItems.some((i) => i.order_id === o.order_id && i.product_id === pid),
            );
          }
          if (upper.includes("(O.ORDER_DATE, O.ORDER_ID) <")) {
            const cd = values[paramIdx++] as string;
            const ci = values[paramIdx++] as string;
            filtered = filtered.filter(
              (o) => o.order_date < cd || (o.order_date === cd && o.order_id < ci),
            );
          }

          filtered.sort(
            (a, b) =>
              b.order_date.localeCompare(a.order_date) || b.order_id.localeCompare(a.order_id),
          );

          const rows = filtered.slice(0, limitVal).map((o) => {
            const cu = visibleCustomers.find((c) => c.customer_id === o.customer_id)!;
            const oItems = visibleItems.filter((i) => i.order_id === o.order_id);
            const totalUnits = oItems.reduce((sum, i) => sum + i.quantity, 0);
            const orderTotal =
              Math.round(oItems.reduce((sum, i) => sum + i.quantity * i.unit_price, 0) * 100) /
              100;
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              status: o.status,
              customer_id: cu.customer_id,
              customer_name: cu.name,
              customer_city: cu.city,
              line_count: oItems.length,
              total_units: totalUnits,
              order_total: orderTotal,
            };
          });
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // get_sales_summary & monthly_revenue
        if (upper.includes("DATE_TRUNC('MONTH', O.ORDER_DATE)")) {
          const orgId = values[0] as string;
          const visibleOrders = rlsFilter(db.orders).filter(
            (o) =>
              o.org_id === orgId && (o.status === "completed" || o.status === "shipped"),
          );
          const visibleItems = rlsFilter(db.order_items);
          const byMonth = new Map<
            string,
            { orders: Set<string>; units: number; revenue: number }
          >();
          for (const o of visibleOrders) {
            const month = o.order_date.slice(0, 7);
            const entry = byMonth.get(month) ?? { orders: new Set(), units: 0, revenue: 0 };
            entry.orders.add(o.order_id);
            for (const item of visibleItems.filter((i) => i.order_id === o.order_id)) {
              entry.units += item.quantity;
              entry.revenue += item.quantity * item.unit_price;
            }
            byMonth.set(month, entry);
          }
          const rows = [...byMonth.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([month, v]) => ({
              key: month,
              label: month,
              month,
              order_count: v.orders.size,
              units_sold: v.units,
              revenue: Math.round(v.revenue * 100) / 100,
            }));
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // Planted-bug / direct RLS check on policy_passages (no WHERE clause)
        if (
          upper === "SELECT DOCUMENT_ID, LINE, ORG_ID, CONTENT FROM PUBLIC.POLICY_PASSAGES ORDER BY DOCUMENT_ID ASC, LINE ASC" ||
          upper === "SELECT DOCUMENT_ID, LINE FROM PUBLIC.POLICY_PASSAGES"
        ) {
          const visible = rlsFilter(db.policy_passages)
            .slice()
            .sort((a, b) => a.document_id.localeCompare(b.document_id) || a.line - b.line)
            .map((p) => ({
              document_id: p.document_id,
              line: p.line,
              org_id: p.org_id,
              content: p.content,
            }));
          return { rows: visible as unknown as R[], rowCount: visible.length };
        }

        // Check if policy_documents row already exists for (org_id, document_id)
        if (
          upper.includes("FROM PUBLIC.POLICY_DOCUMENTS") &&
          upper.includes("WHERE ORG_ID = $1 AND DOCUMENT_ID = $2")
        ) {
          const [orgId, docId] = values as [string, string];
          const rows = rlsFilter(db.policy_documents)
            .filter((d) => d.org_id === orgId && d.document_id === docId)
            .map((d) => ({ ...d }));
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // UPSERT / INSERT INTO public.policy_documents
        if (upper.startsWith("INSERT INTO PUBLIC.POLICY_DOCUMENTS")) {
          const [orgId, documentId, title, source = "mcp"] = values as [
            string,
            string,
            string,
            string?,
          ];
          assertRlsWrite(orgId);
          const now = new Date().toISOString();
          const existing = db.policy_documents.find(
            (d) => d.org_id === orgId && d.document_id === documentId,
          );
          if (existing) {
            existing.title = title;
            existing.source = source ?? "mcp";
            existing.updated_at = now;
            return { rows: [{ ...existing } as unknown as R], rowCount: 1 };
          }
          const created: PolicyDocumentRecord = {
            org_id: orgId,
            document_id: documentId,
            title,
            source: source ?? "mcp",
            created_at: now,
            updated_at: now,
          };
          db.policy_documents.push(created);
          return { rows: [{ ...created } as unknown as R], rowCount: 1 };
        }

        // DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2
        if (upper.startsWith("DELETE FROM PUBLIC.POLICY_PASSAGES")) {
          const [orgId, documentId] = values as [string, string];
          assertRlsWrite(orgId);
          const before = db.policy_passages.length;
          db.policy_passages = db.policy_passages.filter(
            (p) => !(p.org_id === orgId && p.document_id === documentId),
          );
          return { rows: [], rowCount: before - db.policy_passages.length };
        }

        // INSERT INTO public.policy_passages
        if (upper.startsWith("INSERT INTO PUBLIC.POLICY_PASSAGES")) {
          const [orgId, documentId, line, content, rawVec] = values as [
            string,
            string,
            number,
            string,
            string,
          ];
          assertRlsWrite(orgId);
          const hasDoc = rlsFilter(db.policy_documents).some(
            (d) => d.org_id === orgId && d.document_id === documentId,
          );
          if (!hasDoc) {
            const err = new Error("foreign key violation on policy_documents") as Error & {
              code: string;
            };
            err.code = "23503";
            throw err;
          }
          const created: PolicyPassageRecord = {
            org_id: orgId,
            document_id: documentId,
            line: Number(line),
            content,
            embedding: parsePgVectorLiteral(rawVec),
            created_at: new Date().toISOString(),
          };
          db.policy_passages.push(created);
          return { rows: [{ ...created } as unknown as R], rowCount: 1 };
        }

        // search_sales_policy vector search over policy_passages JOIN policy_documents
        if (
          upper.includes("FROM PUBLIC.POLICY_PASSAGES P") &&
          upper.includes("JOIN PUBLIC.POLICY_DOCUMENTS D") &&
          upper.includes("<=>")
        ) {
          const [orgId, rawQueryVec, limitVal = 3] = values as [string, string, number?];
          const queryVec = parsePgVectorLiteral(rawQueryVec);
          const visibleDocs = rlsFilter(db.policy_documents).filter((d) => d.org_id === orgId);
          const docMap = new Map(visibleDocs.map((d) => [d.document_id, d]));
          const scored = rlsFilter(db.policy_passages)
            .filter((p) => p.org_id === orgId && docMap.has(p.document_id))
            .map((p) => {
              const doc = docMap.get(p.document_id)!;
              const dist = vectorCosineDistance(p.embedding, queryVec);
              return {
                document_id: p.document_id,
                document: doc.title,
                line: p.line,
                text: p.content,
                similarity: 1 - dist,
                _dist: dist,
              };
            })
            .sort(
              (a, b) =>
                a._dist - b._dist ||
                a.document_id.localeCompare(b.document_id) ||
                a.line - b.line,
            )
            .slice(0, Number(limitVal ?? 3))
            .map(({ _dist, ...rest }) => rest);
          return { rows: scored as unknown as R[], rowCount: scored.length };
        }

        // Unembedded products lookup for lazy backfill inside find_products
        if (
          upper.includes("FROM PUBLIC.PRODUCTS") &&
          upper.includes("DESCRIPTION_EMBEDDING IS NULL")
        ) {
          const [orgId] = values as [string];
          const rows = rlsFilter(db.products)
            .filter(
              (p) =>
                p.org_id === orgId &&
                p.description.trim().length > 0 &&
                p.description_embedding === null,
            )
            .map((p) => ({
              product_id: p.product_id,
              name: p.name,
              description: p.description,
            }));
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        // UPDATE public.products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2
        if (
          upper.startsWith("UPDATE PUBLIC.PRODUCTS") &&
          upper.includes("SET DESCRIPTION_EMBEDDING")
        ) {
          const [orgId, productId, rawVec] = values as [string, string, string];
          assertRlsWrite(orgId);
          const prod = rlsFilter(db.products).find(
            (p) => p.org_id === orgId && p.product_id === productId,
          );
          if (!prod) return { rows: [], rowCount: 0 };
          prod.description_embedding = parsePgVectorLiteral(rawVec);
          return { rows: [], rowCount: 1 };
        }

        // find_products vector search over public.products JOIN public.categories
        if (
          upper.includes("FROM PUBLIC.PRODUCTS P") &&
          upper.includes("JOIN PUBLIC.CATEGORIES C") &&
          upper.includes("DESCRIPTION_EMBEDDING <=>")
        ) {
          const [orgId, rawQueryVec, limitVal = 5] = values as [string, string, number?];
          const queryVec = parsePgVectorLiteral(rawQueryVec);
          const visibleCategories = rlsFilter(db.categories).filter((c) => c.org_id === orgId);
          const catMap = new Map(visibleCategories.map((c) => [c.category_id, c]));
          const scored = rlsFilter(db.products)
            .filter(
              (p) =>
                p.org_id === orgId &&
                p.description_embedding !== null &&
                catMap.has(p.category_id),
            )
            .map((p) => {
              const cat = catMap.get(p.category_id)!;
              const dist = vectorCosineDistance(p.description_embedding!, queryVec);
              return {
                product_id: p.product_id,
                name: p.name,
                category_name: cat.name,
                catalog_price: p.catalog_price,
                description: p.description,
                similarity: 1 - dist,
                _dist: dist,
              };
            })
            .sort((a, b) => a._dist - b._dist || a.product_id.localeCompare(b.product_id))
            .slice(0, Number(limitVal ?? 5))
            .map(({ _dist, ...rest }) => rest);
          return { rows: scored as unknown as R[], rowCount: scored.length };
        }

        throw new Error(`Unhandled SQL in RLS test driver (inTx=${inTx}): ${sql.slice(0, 120)}`);
      },
      async end() {
        inTx = false;
        tenantId = null;
      },
    };
  };
}

// ============================================================================
// OAuth 2.1 + MCP Test Helpers
// ============================================================================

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
  return { clientId: data.client_id, redirectUri };
}

async function obtainAccessToken(options: {
  clientId: string;
  redirectUri: string;
  email: string;
  password: string;
  name?: string;
  mode: "signup" | "signin";
  selectOrgId?: string;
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
  const loginLocation = authorizeRes.headers.get("location")!;
  expect(loginLocation).toContain("/login?");
  const loginQuery = new URL(loginLocation, "https://example.com").search.slice(1);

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

  // Multi-company picker step (/select-company)
  if (nextUrl.pathname === "/select-company") {
    expect(options.selectOrgId).toBeTruthy();
    const setRes = await SELF.fetch("https://example.com/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.com", cookie },
      body: JSON.stringify({ organizationId: options.selectOrgId }),
    });
    expect(setRes.status).toBe(200);

    const contRes = await SELF.fetch("https://example.com/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.com", cookie },
      body: JSON.stringify({ postLogin: true, oauth_query: nextUrl.search.slice(1) }),
    });
    expect(contRes.status).toBe(200);
    stepBody = (await contRes.json()) as { url?: string };
    expect(stepBody.url).toBeTruthy();
    nextUrl = new URL(stepBody.url!, "https://example.com");
    // Must advance out of /select-company (never loop!).
    expect(nextUrl.pathname).not.toBe("/select-company");
  }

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
  const code = nextUrl.searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tokenRes = await SELF.fetch("https://example.com/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: verifier,
      resource: "https://example.com/mcp",
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string };

  const userRow = await env.AUTH_DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?`)
    .bind(options.email)
    .first<{ id: string }>();

  const targetOrgId =
    options.selectOrgId ??
    (
      await env.AUTH_DB.prepare(
        `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
      )
        .bind(userRow!.id)
        .first<{ organizationId: string }>()
    )!.organizationId;

  return {
    accessToken: tokens.access_token,
    cookie,
    userId: userRow!.id,
    orgId: targetOrgId,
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

// ============================================================================
// Suite Setup: Company A (shared), Company C (shared), Company B (enterprise)
// ============================================================================

let oauthClient!: { clientId: string; redirectUri: string };
let aliceA!: Awaited<ReturnType<typeof obtainAccessToken>>;
let bobB!: Awaited<ReturnType<typeof obtainAccessToken>>;
let carolC!: Awaited<ReturnType<typeof obtainAccessToken>>;

const useRealPostgres = env.TEST_HAS_REAL_POSTGRES === "1";

async function seedCompanyData(
  orgId: string,
  binding: TenantDatabaseBinding,
  dataset: {
    customerId: string;
    customerName: string;
    customerEmail: string;
    customerCity: string;
    categoryId: string;
    categoryName: string;
    productId: string;
    productName: string;
    productDescription: string;
    catalogPrice: number;
    orderId: string;
    orderDate: string;
    quantity: number;
    currency: string;
    threshold: number;
  },
) {
  const ctx: TenantContext = {
    orgId,
    orgName: "Seed",
    userId: "seed",
    email: "seed@example.com",
    userName: "Seed",
    role: "admin",
    tier: binding === "HYPERDRIVE_ENTERPRISE" ? "enterprise" : "shared",
    databaseBinding: binding,
    requestId: "seed-req",
  };

  if (!useRealPostgres) {
    const db = mockDatabases[binding];
    db.customers.push({
      org_id: orgId,
      customer_id: dataset.customerId,
      name: dataset.customerName,
      email: dataset.customerEmail,
      city: dataset.customerCity,
    });
    db.categories.push({
      org_id: orgId,
      category_id: dataset.categoryId,
      name: dataset.categoryName,
      tax_rate: 0.08,
    });
    db.products.push({
      org_id: orgId,
      product_id: dataset.productId,
      category_id: dataset.categoryId,
      name: dataset.productName,
      catalog_price: dataset.catalogPrice,
      description: dataset.productDescription,
      description_embedding: null,
    });
    db.orders.push({
      org_id: orgId,
      order_id: dataset.orderId,
      customer_id: dataset.customerId,
      order_date: dataset.orderDate,
      status: "completed",
    });
    db.order_items.push({
      org_id: orgId,
      order_id: dataset.orderId,
      line_number: 1,
      product_id: dataset.productId,
      quantity: dataset.quantity,
      unit_price: dataset.catalogPrice,
    });
    db.company_settings.push({
      org_id: orgId,
      currency: dataset.currency,
      fiscal_year_start_month: 1,
      sales_threshold: dataset.threshold,
      updated_at: new Date().toISOString(),
    });
    return;
  }

  await forTenant(ctx, async (client) => {
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [orgId, dataset.customerId, dataset.customerName, dataset.customerEmail, dataset.customerCity],
    );
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
       VALUES ($1, $2, $3, 0.0800) ON CONFLICT DO NOTHING`,
      [orgId, dataset.categoryId, dataset.categoryName],
    );
    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
      [
        orgId,
        dataset.productId,
        dataset.categoryId,
        dataset.productName,
        dataset.catalogPrice,
        dataset.productDescription,
      ],
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, $4::date, 'completed') ON CONFLICT DO NOTHING`,
      [orgId, dataset.orderId, dataset.customerId, dataset.orderDate],
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       VALUES ($1, $2, 1, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [orgId, dataset.orderId, dataset.productId, dataset.quantity, dataset.catalogPrice],
    );
    await client.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
       VALUES ($1, $2, 1, $3) ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, sales_threshold = EXCLUDED.sales_threshold`,
      [orgId, dataset.currency, dataset.threshold],
    );
  });
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

  if (!useRealPostgres) {
    setSqlDriverForTesting(createRlsTestDriver());
  }

  oauthClient = await registerTestClient("Step 07 Tenancy Test Client");

  // Company A: Shared tier (HYPERDRIVE_SHARED)
  aliceA = await obtainAccessToken({
    clientId: oauthClient.clientId,
    redirectUri: oauthClient.redirectUri,
    email: "alice@acme.example",
    password: "StrongPassword!123",
    name: "Alice Acme",
    mode: "signup",
  });

  // Company B: Enterprise dedicated tier (HYPERDRIVE_ENTERPRISE)
  bobB = await obtainAccessToken({
    clientId: oauthClient.clientId,
    redirectUri: oauthClient.redirectUri,
    email: "bob@megaretail.example",
    password: "StrongPassword!456",
    name: "Bob Enterprise",
    mode: "signup",
  });

  // Promote Company B to the dedicated enterprise tier in the D1 "tenants" registry.
  await env.AUTH_DB.prepare(
    `UPDATE "tenants" SET "tier" = 'enterprise', "database_binding" = 'HYPERDRIVE_ENTERPRISE' WHERE "org_id" = ?`,
  )
    .bind(bobB.orgId)
    .run();

  // Company C: Second shared-tier company sharing HYPERDRIVE_SHARED with Company A
  carolC = await obtainAccessToken({
    clientId: oauthClient.clientId,
    redirectUri: oauthClient.redirectUri,
    email: "carol@gamma.example",
    password: "StrongPassword!789",
    name: "Carol Gamma",
    mode: "signup",
  });

  await seedCompanyData(aliceA.orgId, "HYPERDRIVE_SHARED", {
    customerId: "CUST-ACME-1",
    customerName: "Acme Corner Store",
    customerEmail: "buyer@acmecorner.example",
    customerCity: "Seattle",
    categoryId: "CAT-ACME",
    categoryName: "Cold Chain",
    productId: "SKU-ACME-1",
    productName: "Insulated Thermal Liner (20pk)",
    productDescription:
      "Insulated cold-chain box liners that keep temperature-sensitive vaccines, biologics, and frozen food cold during transit.",
    catalogPrice: 25.0,
    orderId: "ORD-ACME-001",
    orderDate: "2025-11-10",
    quantity: 4,
    currency: "USD",
    threshold: 1000,
  });

  await seedCompanyData(bobB.orgId, "HYPERDRIVE_ENTERPRISE", {
    customerId: "CUST-ENT-1",
    customerName: "MegaRetail Flagship",
    customerEmail: "procurement@megaretail.example",
    customerCity: "New York",
    categoryId: "CAT-ENT",
    categoryName: "Enterprise Freight",
    productId: "SKU-ENT-1",
    productName: "Enterprise Pallet Wrap",
    productDescription:
      "Heavy-gauge industrial stretch wrap film engineered to stabilize oversized freight pallets on long-haul trucks.",
    catalogPrice: 500.0,
    orderId: "ORD-ENT-001",
    orderDate: "2025-11-12",
    quantity: 10,
    currency: "EUR",
    threshold: 5000,
  });

  await seedCompanyData(carolC.orgId, "HYPERDRIVE_SHARED", {
    customerId: "CUST-GAMMA-1",
    customerName: "Gamma Supply Co",
    customerEmail: "orders@gammasupply.example",
    customerCity: "Austin",
    categoryId: "CAT-GAMMA",
    categoryName: "Breakroom & Pantry",
    productId: "SKU-GAMMA-1",
    productName: "Whole-Bean Espresso (5lb Bag)",
    productDescription:
      "Dark-roast whole-bean Arabica espresso coffee roasted for office breakrooms and cafe grinders.",
    catalogPrice: 40.0,
    orderId: "ORD-GAMMA-001",
    orderDate: "2025-11-15",
    quantity: 5,
    currency: "GBP",
    threshold: 2500,
  });
}, 30_000);

afterAll(() => {
  setSqlDriverForTesting(null);
});

// ============================================================================
// 1. Schema Guard: Zero org_id / user_id Inputs & No Switch-Company Tool
// ============================================================================

describe("cross-tenant schema and tool-argument guards", () => {
  it("exposes no org_id or user_id inputs and no switch-company tool", async () => {
    const listRes = await callMcp(aliceA.accessToken, "tools/list", undefined, "tools-list-1");
    expect(listRes.status).toBe(200);
    const tools = listRes.body.result.tools as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;

    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("list_orders");
    expect(toolNames).toContain("get_order");
    expect(toolNames).toContain("get_sales_summary");
    expect(toolNames).toContain("create_order");
    expect(toolNames).toContain("list_my_companies");
    expect(toolNames).toContain("get_company_settings");
    expect(toolNames).toContain("update_company_settings");
    expect(toolNames).toContain("invite_member");
    expect(toolNames).toContain("remove_member");
    expect(toolNames).toContain("add_policy_document");
    expect(toolNames).toContain("search_sales_policy");
    expect(toolNames).toContain("find_products");
    expect(toolNames).not.toContain("semantic_search");
    expect(toolNames.some((n) => n.includes("switch"))).toBe(false);

    const forbiddenKeys = new Set(["org_id", "orgId", "company_id", "companyId", "user_id", "userId", "tenant_id", "tenantId"]);
    for (const tool of tools) {
      const propNames = Object.keys(tool.inputSchema?.properties ?? {});
      for (const prop of propNames) {
        expect(forbiddenKeys.has(prop), `Tool ${tool.name} must not accept ${prop}`).toBe(false);
      }
    }
  });

  it("rejects a tool call that passes another company's org_id as an argument", async () => {
    const res = await callTool(
      aliceA.accessToken,
      "list_orders",
      { org_id: bobB.orgId, limit: 5 },
      "bad-arg-1",
    );
    expect(res.status).toBe(200);
    // Strict Zod schema rejects unrecognized org_id argument.
    const failed = Boolean(res.body.error) || Boolean(res.body.result?.isError);
    expect(failed).toBe(true);
  });
});

// ============================================================================
// 2. Shared vs. Dedicated Routing & Cross-Tenant Tool Isolation
// ============================================================================

describe("shared vs. dedicated routing and tool isolation", () => {
  it("routes shared companies to HYPERDRIVE_SHARED and enterprise companies to HYPERDRIVE_ENTERPRISE", async () => {
    routedBindingsLog.length = 0;

    const aliceOrders = await callTool(aliceA.accessToken, "list_orders", {}, "list-alice-1");
    expect(aliceOrders.status).toBe(200);
    expect(aliceOrders.body.result.isError).not.toBe(true);
    const aliceIds = aliceOrders.body.result.structuredContent.orders.map(
      (o: { orderId: string }) => o.orderId,
    );
    expect(aliceIds).toEqual(["ORD-ACME-001"]);

    const bobOrders = await callTool(bobB.accessToken, "list_orders", {}, "list-bob-1");
    expect(bobOrders.status).toBe(200);
    expect(bobOrders.body.result.isError).not.toBe(true);
    const bobIds = bobOrders.body.result.structuredContent.orders.map(
      (o: { orderId: string }) => o.orderId,
    );
    expect(bobIds).toEqual(["ORD-ENT-001"]);

    const carolOrders = await callTool(carolC.accessToken, "list_orders", {}, "list-carol-1");
    expect(carolOrders.status).toBe(200);
    const carolIds = carolOrders.body.result.structuredContent.orders.map(
      (o: { orderId: string }) => o.orderId,
    );
    expect(carolIds).toEqual(["ORD-GAMMA-001"]);

    if (!useRealPostgres) {
      expect(routedBindingsLog).toContainEqual({
        binding: "HYPERDRIVE_SHARED",
        tenantId: aliceA.orgId,
      });
      expect(routedBindingsLog).toContainEqual({
        binding: "HYPERDRIVE_ENTERPRISE",
        tenantId: bobB.orgId,
      });
      expect(routedBindingsLog).toContainEqual({
        binding: "HYPERDRIVE_SHARED",
        tenantId: carolC.orgId,
      });
      // Enterprise tenant must never touch HYPERDRIVE_SHARED.
      expect(
        routedBindingsLog.some(
          (entry) => entry.tenantId === bobB.orgId && entry.binding === "HYPERDRIVE_SHARED",
        ),
      ).toBe(false);
    }
  });

  it("blocks guessed order IDs across both dedicated and shared companies with identical 'Order not found.' errors", async () => {
    const crossDedicated = await callTool(
      aliceA.accessToken,
      "get_order",
      { orderId: "ORD-ENT-001" },
      "guess-ent-1",
    );
    const crossShared = await callTool(
      aliceA.accessToken,
      "get_order",
      { orderId: "ORD-GAMMA-001" },
      "guess-gamma-1",
    );
    const missing = await callTool(
      aliceA.accessToken,
      "get_order",
      { orderId: "ORD-DOES-NOT-EXIST" },
      "guess-missing-1",
    );

    expect(crossDedicated.body.result.isError).toBe(true);
    expect(crossShared.body.result.isError).toBe(true);
    expect(missing.body.result.isError).toBe(true);

    const msgEnt = crossDedicated.body.result.content[0].text;
    const msgGamma = crossShared.body.result.content[0].text;
    const msgMissing = missing.body.result.content[0].text;
    expect(msgEnt).toBe("Order not found.");
    expect(msgGamma).toBe(msgMissing);
    expect(msgEnt).toBe(msgMissing);
  });

  it("creates orders transactionally copying catalog_price, and blocks cross-company customers/products", async () => {
    const createOk = await callTool(
      aliceA.accessToken,
      "create_order",
      {
        customerId: "CUST-ACME-1",
        orderDate: "2025-12-01",
        status: "completed",
        items: [{ productId: "SKU-ACME-1", quantity: 3 }],
      },
      "create-ok-1",
    );
    expect(createOk.body.result.isError).not.toBe(true);
    const createdOrder = createOk.body.result.structuredContent.order;
    expect(createdOrder.orderTotal).toBe(75);
    expect(createdOrder.items[0].unitPrice).toBe(25);

    // Company A cannot create an order using Company B's or Company C's customer or product.
    const crossCust = await callTool(
      aliceA.accessToken,
      "create_order",
      {
        customerId: "CUST-GAMMA-1",
        items: [{ productId: "SKU-ACME-1", quantity: 1 }],
      },
      "create-cross-cust-1",
    );
    expect(crossCust.body.result.isError).toBe(true);

    const crossSku = await callTool(
      aliceA.accessToken,
      "create_order",
      {
        customerId: "CUST-ACME-1",
        items: [{ productId: "SKU-ENT-1", quantity: 1 }],
      },
      "create-cross-sku-1",
    );
    expect(crossSku.body.result.isError).toBe(true);

    // Verify pagination works for Alice (now has 2 orders) and never returns Bob/Carol orders.
    const page1 = await callTool(aliceA.accessToken, "list_orders", { limit: 1 }, "page-1");
    expect(page1.body.result.structuredContent.orders).toHaveLength(1);
    expect(page1.body.result.structuredContent.hasMore).toBe(true);
    const cursor = page1.body.result.structuredContent.nextCursor as string;
    expect(cursor).toBeTruthy();

    const page2 = await callTool(
      aliceA.accessToken,
      "list_orders",
      { limit: 1, cursor },
      "page-2",
    );
    expect(page2.body.result.structuredContent.orders).toHaveLength(1);
    expect(page2.body.result.structuredContent.orders[0].orderId).not.toBe(
      page1.body.result.structuredContent.orders[0].orderId,
    );
  });

  it("isolates sales summaries so Company A never aggregates Company B or C revenue", async () => {
    const aliceSummary = await callTool(
      aliceA.accessToken,
      "get_sales_summary",
      { groupBy: "month" },
      "sum-alice-1",
    );
    const bobSummary = await callTool(
      bobB.accessToken,
      "get_sales_summary",
      { groupBy: "month" },
      "sum-bob-1",
    );

    // Alice: ORD-ACME-001 (4 * 25 = 100) + newly created order (3 * 25 = 75) = 175
    expect(aliceSummary.body.result.structuredContent.grandTotalRevenue).toBe(175);
    // Bob (enterprise): ORD-ENT-001 (10 * 500 = 5000)
    expect(bobSummary.body.result.structuredContent.grandTotalRevenue).toBe(5000);
  });
});

// ============================================================================
// 3. Resources, Prompts, and Workers KV Key Isolation
// ============================================================================

describe("cross-tenant resource, prompt, and KV cache isolation", () => {
  it("blocks reading another company's order URI and lists only the caller's resources", async () => {
    const listRes = await callMcp(aliceA.accessToken, "resources/list", undefined, "res-list-1");
    expect(listRes.status).toBe(200);
    const uris = (listRes.body.result.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(uris).toContain("stockroom://orders/ORD-ACME-001");
    expect(uris).not.toContain("stockroom://orders/ORD-ENT-001");
    expect(uris).not.toContain("stockroom://orders/ORD-GAMMA-001");

    const ownRead = await callMcp(
      aliceA.accessToken,
      "resources/read",
      { uri: "stockroom://orders/ORD-ACME-001" },
      "res-own-1",
    );
    expect(ownRead.status).toBe(200);
    expect(ownRead.body.error).toBeUndefined();
    expect(ownRead.body.result.contents[0].text).toContain("ORD-ACME-001");

    const crossEntRead = await callMcp(
      aliceA.accessToken,
      "resources/read",
      { uri: "stockroom://orders/ORD-ENT-001" },
      "res-cross-ent-1",
    );
    expect(crossEntRead.body.error).toBeDefined();
    expect(crossEntRead.body.error.message).toContain("Order not found.");

    const crossGammaRead = await callMcp(
      aliceA.accessToken,
      "resources/read",
      { uri: "stockroom://orders/ORD-GAMMA-001" },
      "res-cross-gamma-1",
    );
    expect(crossGammaRead.body.error).toBeDefined();
    expect(crossGammaRead.body.error.message).toContain("Order not found.");
  });

  it("blocks cross-company orderId in prompts/get and rejects extra org_id prompt args", async () => {
    const crossPrompt = await callMcp(
      aliceA.accessToken,
      "prompts/get",
      { name: "company_sales_brief", arguments: { orderId: "ORD-ENT-001" } },
      "prompt-cross-1",
    );
    expect(crossPrompt.body.error).toBeDefined();
    expect(crossPrompt.body.error.message).toContain("Order not found.");

    const ownPrompt = await callMcp(
      aliceA.accessToken,
      "prompts/get",
      { name: "company_sales_brief", arguments: { orderId: "ORD-ACME-001" } },
      "prompt-own-1",
    );
    expect(ownPrompt.body.error).toBeUndefined();
    expect(ownPrompt.body.result.messages[0].content.text).toContain("ORD-ACME-001");
  });

  it("isolates Workers KV settings keys per company and clears cache on admin update", async () => {
    // 1. Read Alice (DB -> KV backfill) and Bob (DB -> KV backfill)
    const aliceRead1 = await callTool(aliceA.accessToken, "get_company_settings", {}, "set-a-1");
    expect(aliceRead1.body.result.structuredContent.settings.currency).toBe("USD");
    expect(aliceRead1.body.result.structuredContent.source).toBe("database");

    const bobRead1 = await callTool(bobB.accessToken, "get_company_settings", {}, "set-b-1");
    expect(bobRead1.body.result.structuredContent.settings.currency).toBe("EUR");
    expect(bobRead1.body.result.structuredContent.source).toBe("database");

    // 2. Second read hits KV cache with distinct tenant-scoped keys
    const aliceRead2 = await callTool(aliceA.accessToken, "get_company_settings", {}, "set-a-2");
    expect(aliceRead2.body.result.structuredContent.source).toBe("kv_cache");
    expect(aliceRead2.body.result.structuredContent.settings.currency).toBe("USD");

    const keyA = tenantKey({ orgId: aliceA.orgId }, "settings");
    const keyB = tenantKey({ orgId: bobB.orgId }, "settings");
    expect(keyA).toBe(`org:${aliceA.orgId}:settings`);
    expect(keyB).toBe(`org:${bobB.orgId}:settings`);
    expect(await env.SETTINGS_KV.get(keyA)).toContain("USD");
    expect(await env.SETTINGS_KV.get(keyB)).toContain("EUR");

    // 3. Updating Alice's settings clears ONLY Alice's KV key and never touches Bob's
    const updateA = await callTool(
      aliceA.accessToken,
      "update_company_settings",
      { currency: "CAD", fiscalYearStartMonth: 4, salesThreshold: 3200 },
      "upd-a-1",
    );
    expect(updateA.body.result.isError).not.toBe(true);
    expect(updateA.body.result.structuredContent.cacheCleared).toBe(true);
    expect(await env.SETTINGS_KV.get(keyA)).toBeNull();
    expect(await env.SETTINGS_KV.get(keyB)).toContain("EUR");

    const aliceRead3 = await callTool(aliceA.accessToken, "get_company_settings", {}, "set-a-3");
    expect(aliceRead3.body.result.structuredContent.source).toBe("database");
    expect(aliceRead3.body.result.structuredContent.settings.currency).toBe("CAD");
    expect(aliceRead3.body.result.structuredContent.settings.fiscalYearStartMonth).toBe(4);
    expect(aliceRead3.body.result.structuredContent.settings.salesThreshold).toBe(3200);
  });
});

// ============================================================================
// 4. Planted-Bug RLS Tests (WHERE Clause Removed & Unset Tenant Fail-Closed)
// ============================================================================

describe("Row-Level Security defense-in-depth (planted-bug proofs)", () => {
  it("blocks Company C and Company B rows even when a query omits its WHERE org_id clause", async () => {
    const ctxA: TenantContext = {
      orgId: aliceA.orgId,
      orgName: "Alice's Company",
      userId: aliceA.userId,
      email: "alice@acme.example",
      userName: "Alice",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE_SHARED",
      requestId: "rls-bug-test-1",
    };

    // Planted bug: NO WHERE org_id = ... clause at all!
    const rows = await forTenant(ctxA, async (client) => {
      const res = await client.query<{ order_id: string; org_id: string }>(
        `SELECT order_id, org_id FROM public.orders ORDER BY order_id ASC`,
      );
      return res.rows;
    });

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.org_id === aliceA.orgId)).toBe(true);
    expect(rows.some((r) => r.order_id === "ORD-GAMMA-001")).toBe(false);
    expect(rows.some((r) => r.order_id === "ORD-ENT-001")).toBe(false);
  });

  it("fails closed (zero rows) when a query runs outside forTenant with no app.tenant_id set", async () => {
    const rows = await withHyperdriveClient("HYPERDRIVE_SHARED", async (client) => {
      const res = await client.query<{ order_id: string }>(`SELECT order_id FROM public.orders`);
      return res.rows;
    });
    expect(rows).toEqual([]);
  });

  it("blocks writing another company's org_id via WITH CHECK policy", async () => {
    const ctxA: TenantContext = {
      orgId: aliceA.orgId,
      orgName: "Alice's Company",
      userId: aliceA.userId,
      email: "alice@acme.example",
      userName: "Alice",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE_SHARED",
      requestId: "rls-with-check-1",
    };

    await expect(
      forTenant(ctxA, async (client) => {
        await client.query(
          `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
           VALUES ($1, 'JPY', 1, 999, now())`,
          [carolC.orgId],
        );
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it.skipIf(!useRealPostgres)(
    "verifies stockroom_connector has rolbypassrls = false and FORCE RLS on every business table in real Postgres",
    async () => {
      for (const binding of ["HYPERDRIVE_SHARED", "HYPERDRIVE_ENTERPRISE"] as const) {
        const result = await withHyperdriveClient(binding, async (client) => {
          const roleRes = await client.query<{ rolname: string; rolbypassrls: boolean }>(
            `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_connector'`,
          );
          const tablesRes = await client.query<{
            relname: string;
            relrowsecurity: boolean;
            relforcerowsecurity: boolean;
          }>(
            `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
             FROM pg_class c
             INNER JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items', 'company_settings', 'policy_documents', 'policy_passages')`,
          );
          return { role: roleRes.rows[0], tables: tablesRes.rows };
        });

        expect(result.role?.rolbypassrls).toBe(false);
        expect(result.tables).toHaveLength(8);
        for (const tbl of result.tables) {
          expect(tbl.relrowsecurity, `${binding}.${tbl.relname} RLS enabled`).toBe(true);
          expect(tbl.relforcerowsecurity, `${binding}.${tbl.relname} FORCE RLS`).toBe(true);
        }
      }
    },
  );
});

// ============================================================================
// 5. Company Lifecycle: Invitations, Multi-Company Picker, Demotion & Removal
// ============================================================================

describe("company lifecycle, switching refusal, demotion, and immediate revocation on removal", () => {
  let invitationId = "";
  let charliePersonal!: Awaited<ReturnType<typeof obtainAccessToken>>;
  let charlieInA!: Awaited<ReturnType<typeof obtainAccessToken>>;

  it("enforces RFC 9728 401 on unauthenticated /mcp and 403 on disallowed browser Origin", async () => {
    const unauth = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "unauth-1", method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://example.com/.well-known/oauth-protected-resource/mcp"',
    );

    const badOrigin = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(badOrigin.status).toBe(403);
  });

  it("refuses switching active company to one the user does not belong to", async () => {
    const res = await SELF.fetch("https://example.com/api/auth/organization/set-active", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://example.com",
        cookie: carolC.cookie,
      },
      body: JSON.stringify({ organizationId: bobB.orgId }),
    });
    expect(res.ok).toBe(false);
  });

  it("creates an invitation and enforces verified-email match on /invitations/accept", async () => {
    // 1. Alice (admin of Company A) invites Charlie as a regular member.
    const inviteRes = await callTool(
      aliceA.accessToken,
      "invite_member",
      { email: "charlie@acme.example", role: "member" },
      "inv-1",
    );
    expect(inviteRes.body.result.isError).not.toBe(true);
    invitationId = inviteRes.body.result.structuredContent.invitationId as string;
    expect(invitationId).toBeTruthy();

    // Unauthenticated GET /invitations/accept redirects to /login.
    const unauthGet = await SELF.fetch(
      `https://example.com/invitations/accept?id=${encodeURIComponent(invitationId)}`,
      { redirect: "manual" },
    );
    expect(unauthGet.status).toBe(302);
    expect(unauthGet.headers.get("location")).toContain("/login?next=");

    // 2. Charlie signs up (starts with emailVerified = 0 in Better Auth).
    charliePersonal = await obtainAccessToken({
      clientId: oauthClient.clientId,
      redirectUri: oauthClient.redirectUri,
      email: "charlie@acme.example",
      password: "StrongPassword!000",
      name: "Charlie Member",
      mode: "signup",
    });

    // 3. Unverified email MUST be rejected on both GET and POST /invitations/accept.
    const unverifiedRes = await SELF.fetch("https://example.com/invitations/accept", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://example.com",
        cookie: charliePersonal.cookie,
      },
      body: JSON.stringify({ invitationId }),
    });
    expect(unverifiedRes.status).toBe(403);

    // 4. Another verified user (Bob) with a different email MUST also be rejected.
    await env.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`)
      .bind(bobB.userId)
      .run();
    const mismatchRes = await SELF.fetch("https://example.com/invitations/accept", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://example.com",
        cookie: bobB.cookie,
      },
      body: JSON.stringify({ invitationId }),
    });
    expect(mismatchRes.status).toBe(403);

    // 5. Once Charlie's email is verified, GET shows acceptance page and POST joins Company A.
    await env.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`)
      .bind(charliePersonal.userId)
      .run();

    const verifiedGet = await SELF.fetch(
      `https://example.com/invitations/accept?id=${encodeURIComponent(invitationId)}`,
      { headers: { cookie: charliePersonal.cookie } },
    );
    expect(verifiedGet.status).toBe(200);

    const acceptRes = await SELF.fetch("https://example.com/invitations/accept", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://example.com",
        cookie: charliePersonal.cookie,
      },
      body: JSON.stringify({ invitationId }),
    });
    expect(acceptRes.status).toBe(200);
    const acceptedBody = (await acceptRes.json()) as {
      accepted: boolean;
      organizationId: string;
      role: string;
    };
    expect(acceptedBody.accepted).toBe(true);
    expect(acceptedBody.organizationId).toBe(aliceA.orgId);
    expect(acceptedBody.role).toBe("member");
  });

  it("lets a two-company user pick Company A without looping and enforces member vs. admin roles", async () => {
    // Charlie now belongs to TWO companies (Personal + Alice's Company).
    charlieInA = await obtainAccessToken({
      clientId: oauthClient.clientId,
      redirectUri: oauthClient.redirectUri,
      email: "charlie@acme.example",
      password: "StrongPassword!000",
      mode: "signin",
      selectOrgId: aliceA.orgId,
    });

    const companiesRes = await callTool(
      charlieInA.accessToken,
      "list_my_companies",
      {},
      "my-cos-1",
    );
    expect(companiesRes.body.result.structuredContent.companies).toHaveLength(2);
    expect(companiesRes.body.result.structuredContent.switchInstructions).toContain("reconnect");

    const charlieOrders = await callTool(charlieInA.accessToken, "list_orders", {}, "ch-ord-1");
    expect(charlieOrders.body.result.isError).not.toBe(true);

    for (const [tool, args] of [
      ["update_company_settings", { currency: "EUR", fiscalYearStartMonth: 1, salesThreshold: 10 }],
      ["list_company_members", {}],
      ["invite_member", { email: "anyone@acme.example", role: "member" }],
      ["remove_member", { memberEmail: "alice@acme.example" }],
      [
        "add_policy_document",
        {
          title: "Unauthorized Member Policy",
          content: "1. Members must never be able to write policy documents.",
        },
      ],
    ] as const) {
      const denied = await callTool(charlieInA.accessToken, tool, args, `deny-${tool}`);
      expect(denied.body.result.isError).toBe(true);
      expect(denied.body.result.content[0].text).toContain("403 Forbidden");
    }
  });

  it("revokes admin tools on the very next call after demotion and revokes all access immediately on removal", async () => {
    // Promote Charlie to admin -> update_company_settings succeeds.
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'admin' WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(aliceA.orgId, charlieInA.userId)
      .run();
    const promotedUpdate = await callTool(
      charlieInA.accessToken,
      "update_company_settings",
      { currency: "USD", fiscalYearStartMonth: 7, salesThreshold: 2000 },
      "prom-upd-1",
    );
    expect(promotedUpdate.body.result.isError).not.toBe(true);

    // Demote Charlie back to member -> IMMEDIATELY blocked on next call with the SAME token!
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(aliceA.orgId, charlieInA.userId)
      .run();
    const demotedUpdate = await callTool(
      charlieInA.accessToken,
      "update_company_settings",
      { currency: "EUR", fiscalYearStartMonth: 1, salesThreshold: 10 },
      "dem-upd-1",
    );
    expect(demotedUpdate.body.result.isError).toBe(true);
    expect(demotedUpdate.body.result.content[0].text).toContain("403 Forbidden");

    // Cross-company remove_member: Alice cannot remove Bob (who belongs to Company B).
    const crossRemove = await callTool(
      aliceA.accessToken,
      "remove_member",
      { memberEmail: "bob@megaretail.example" },
      "rem-cross-1",
    );
    expect(crossRemove.body.result.isError).toBe(true);
    expect(crossRemove.body.result.content[0].text).toBe("Member not found in this company.");

    // Alice removes Charlie from Company A -> Charlie's still-valid token is IMMEDIATELY rejected on the next call!
    const removeCharlie = await callTool(
      aliceA.accessToken,
      "remove_member",
      { memberEmail: "charlie@acme.example" },
      "rem-ch-1",
    );
    expect(removeCharlie.body.result.isError).not.toBe(true);
    expect(removeCharlie.body.result.structuredContent.removedEmail).toBe("charlie@acme.example");

    const afterRemoval = await callTool(charlieInA.accessToken, "list_orders", {}, "ch-after-rem");
    expect(afterRemoval.status).toBe(403);
    expect(afterRemoval.body.error.message).toContain("no longer a member");

    // Last-admin guard: Alice cannot remove herself when she is the sole remaining admin.
    const selfRemove = await callTool(
      aliceA.accessToken,
      "remove_member",
      { memberEmail: "alice@acme.example" },
      "rem-self-1",
    );
    expect(selfRemove.body.result.isError).toBe(true);
    expect(selfRemove.body.result.content[0].text).toContain("last admin");
  });
});

// ============================================================================
// 6. Step 08: Semantic Policy Search, Version Replacement, Abstention & Product Search Isolation
// ============================================================================

describe("Step 08 cross-tenant semantic search, policy versioning, abstention, and product search", () => {
  it("stores company policies, cites document + line, replaces previous versions without duplicates, and isolates shared + enterprise tenants", async () => {
    // 1. Admin of Company A (shared), Company B (enterprise), and Company C (shared) add distinct policies.
    const addA1 = await callTool(
      aliceA.accessToken,
      "add_policy_document",
      {
        title: "Discount Policy",
        content: [
          "1. First-time buyers at Acme qualify for at most a 5% introductory discount.",
          "2. Repeat wholesale orders of 50 or more cases qualify for up to a 10% volume discount.",
        ].join("\n"),
      },
      "pol-a-1",
    );
    expect(addA1.body.result.isError).not.toBe(true);
    expect(addA1.body.result.structuredContent.passageCount).toBe(2);
    expect(addA1.body.result.structuredContent.replacedPreviousVersion).toBe(false);

    const addB1 = await callTool(
      bobB.accessToken,
      "add_policy_document",
      {
        title: "Discount Policy",
        content: [
          "1. New enterprise retail accounts qualify for up to a 12% onboarding discount.",
          "2. Annual pallet commitments qualify for up to a 20% volume discount (code OMEGA-SILO-992).",
          "3. Bonded cold-warehouse charter shipments require VP logistics approval.",
        ].join("\n"),
      },
      "pol-b-1",
    );
    expect(addB1.body.result.isError).not.toBe(true);
    expect(addB1.body.result.structuredContent.passageCount).toBe(3);

    const addC1 = await callTool(
      carolC.accessToken,
      "add_policy_document",
      {
        title: "Returns Policy",
        content: [
          "1. Opened espresso bags and pantry items at Gamma Supply are final sale and non-refundable (code GAMMA-POOL-404).",
          "2. Unopened office cartons may be returned within 14 days with a 15% restocking fee.",
        ].join("\n"),
      },
      "pol-c-1",
    );
    expect(addC1.body.result.isError).not.toBe(true);

    // 2. Same discount question asked by Company A vs Company B returns each company's own cited rule + line.
    const searchA = await callTool(
      aliceA.accessToken,
      "search_sales_policy",
      { question: "Can I give a 15% discount to a first-time buyer?" },
      "srch-a-1",
    );
    expect(searchA.body.result.isError).not.toBe(true);
    expect(searchA.body.result.structuredContent.abstained).toBe(false);
    const passagesA = searchA.body.result.structuredContent.passages as Array<{
      document: string;
      line: number;
      text: string;
      similarity: number;
    }>;
    expect(passagesA.length).toBeGreaterThan(0);
    expect(passagesA[0].document).toBe("Discount Policy");
    expect(passagesA[0].line).toBe(1);
    expect(passagesA[0].text).toContain("5%");
    expect(JSON.stringify(passagesA)).not.toContain("OMEGA-SILO-992");
    expect(JSON.stringify(passagesA)).not.toContain("GAMMA-POOL-404");

    const searchB = await callTool(
      bobB.accessToken,
      "search_sales_policy",
      { question: "What discount can a new customer account receive?" },
      "srch-b-1",
    );
    expect(searchB.body.result.structuredContent.abstained).toBe(false);
    expect(searchB.body.result.structuredContent.passages[0].document).toBe("Discount Policy");
    expect(searchB.body.result.structuredContent.passages[0].line).toBe(1);
    expect(searchB.body.result.structuredContent.passages[0].text).toContain("12%");

    // 3. Cross-tenant search: Alice searching for Company C's espresso returns rule or Company B's charter rule
    //    never sees another company's passage and abstains cleanly!
    const crossSearchGamma = await callTool(
      aliceA.accessToken,
      "search_sales_policy",
      { question: "Can a buyer return opened espresso coffee bags?" },
      "srch-cross-c",
    );
    expect(crossSearchGamma.body.result.structuredContent.abstained).toBe(true);
    expect(crossSearchGamma.body.result.structuredContent.passages).toEqual([]);
    expect(JSON.stringify(crossSearchGamma.body.result)).not.toContain("GAMMA-POOL-404");

    const crossSearchEnt = await callTool(
      aliceA.accessToken,
      "search_sales_policy",
      { question: "Who approves bonded warehouse charter shipments?" },
      "srch-cross-b",
    );
    expect(crossSearchEnt.body.result.structuredContent.abstained).toBe(true);
    expect(crossSearchEnt.body.result.structuredContent.passages).toEqual([]);
    expect(JSON.stringify(crossSearchEnt.body.result)).not.toContain("OMEGA-SILO-992");

    // 4. Off-topic question abstains cleanly for every company.
    const offTopic = await callTool(
      aliceA.accessToken,
      "search_sales_policy",
      { question: "How many paid vacation days do software engineers get each year?" },
      "srch-off-1",
    );
    expect(offTopic.body.result.structuredContent.abstained).toBe(true);
    expect(offTopic.body.result.structuredContent.passages).toEqual([]);
    expect(offTopic.body.result.structuredContent.message).toMatch(/do not cover|does not cover/i);

    // 5. Updating an existing document replaces the previous version atomically (no duplicate old rules).
    const replaceA = await callTool(
      aliceA.accessToken,
      "add_policy_document",
      {
        title: "Discount Policy",
        content: [
          "1. First-time buyers at Acme qualify for at most an 8% introductory discount.",
          "2. Repeat wholesale orders of 50 or more cases qualify for up to a 10% volume discount.",
        ].join("\n"),
      },
      "pol-a-replace",
    );
    expect(replaceA.body.result.isError).not.toBe(true);
    expect(replaceA.body.result.structuredContent.replacedPreviousVersion).toBe(true);
    expect(replaceA.body.result.structuredContent.passageCount).toBe(2);

    const afterReplace = await callTool(
      aliceA.accessToken,
      "search_sales_policy",
      { question: "Can I give a discount to a first-time buyer?" },
      "srch-a-after-replace",
    );
    expect(afterReplace.body.result.structuredContent.abstained).toBe(false);
    const updatedTexts = (
      afterReplace.body.result.structuredContent.passages as Array<{ text: string }>
    ).map((p) => p.text);
    expect(updatedTexts[0]).toContain("8%");
    expect(updatedTexts.some((t) => t.includes("5%"))).toBe(false);
  });

  it("finds products by meaning within the caller's company and never leaks products across shared or dedicated tenants", async () => {
    // Alice (Company A) has cold-chain vaccine thermal liners; Bob (Company B) has pallet stretch wrap; Carol (Company C) has espresso beans.
    const coldSearchA = await callTool(
      aliceA.accessToken,
      "find_products",
      { query: "something for keeping vaccines cold during shipping" },
      "prod-a-cold",
    );
    expect(coldSearchA.body.result.isError).not.toBe(true);
    const productsA = coldSearchA.body.result.structuredContent.products as Array<{
      productId: string;
      name: string;
    }>;
    expect(productsA.length).toBeGreaterThan(0);
    expect(productsA[0].productId).toBe("SKU-ACME-1");
    expect(productsA.some((p) => p.productId === "SKU-ENT-1")).toBe(false);
    expect(productsA.some((p) => p.productId === "SKU-GAMMA-1")).toBe(false);

    // Alice searching for Carol's coffee or Bob's freight pallet wrap never sees their products.
    const coffeeSearchAsAlice = await callTool(
      aliceA.accessToken,
      "find_products",
      { query: "dark roast whole bean espresso coffee for office breakrooms" },
      "prod-a-coffee",
    );
    expect(coffeeSearchAsAlice.body.result.structuredContent.products).toEqual([]);

    // Carol searching for coffee finds her own SKU-GAMMA-1.
    const coffeeSearchAsCarol = await callTool(
      carolC.accessToken,
      "find_products",
      { query: "dark roast espresso coffee beans for office breakroom grinder" },
      "prod-c-coffee",
    );
    expect(coffeeSearchAsCarol.body.result.structuredContent.products[0].productId).toBe(
      "SKU-GAMMA-1",
    );

    // Passing org_id to search_sales_policy or find_products is rejected by strict Zod 4 schemas.
    for (const [tool, badArgs] of [
      ["search_sales_policy", { question: "discounts", org_id: bobB.orgId }],
      ["find_products", { query: "pallet wrap", org_id: bobB.orgId }],
      ["add_policy_document", { title: "X", content: "1. Rule", org_id: bobB.orgId }],
    ] as const) {
      const bad = await callTool(aliceA.accessToken, tool, badArgs, `bad-org-${tool}`);
      expect(Boolean(bad.body.error) || Boolean(bad.body.result?.isError)).toBe(true);
    }
  });

  it("enforces forced RLS on policy_passages and policy_documents when WHERE org_id is omitted or app.tenant_id is unset", async () => {
    const ctxA: TenantContext = {
      orgId: aliceA.orgId,
      orgName: "Alice's Company",
      userId: aliceA.userId,
      email: "alice@acme.example",
      userName: "Alice",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE_SHARED",
      requestId: "rls-passages-1",
    };

    // Planted bug: query policy_passages with NO WHERE org_id clause inside HYPERDRIVE_SHARED
    // (where both Company A and Company C store passages).
    const rows = await forTenant(ctxA, async (client) => {
      const res = await client.query<{
        document_id: string;
        line: number;
        org_id: string;
        content: string;
      }>(
        `SELECT document_id, line, org_id, content FROM public.policy_passages ORDER BY document_id ASC, line ASC`,
      );
      return res.rows;
    });
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.org_id === aliceA.orgId)).toBe(true);
    expect(rows.some((r) => r.content.includes("GAMMA-POOL-404"))).toBe(false);

    // Fail-closed: querying policy_passages outside forTenant returns zero rows.
    const unsetRows = await withHyperdriveClient("HYPERDRIVE_SHARED", async (client) => {
      const res = await client.query<{ document_id: string; line: number }>(
        `SELECT document_id, line FROM public.policy_passages`,
      );
      return res.rows;
    });
    expect(unsetRows).toEqual([]);

    // WITH CHECK: Company A cannot insert a policy_documents row tagged with Company C's org_id.
    await expect(
      forTenant(ctxA, async (client) => {
        await client.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title, source) VALUES ($1, 'hijack', 'Hijack', 'mcp')`,
          [carolC.orgId],
        );
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

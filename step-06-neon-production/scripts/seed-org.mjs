// Copies the demo company's sales dataset ('org_demo_stockroom') into a target company
// (org_id) across both staging.flat_sales and the normalized 3NF tables, while obeying
// FORCE ROW LEVEL SECURITY:
//   - Transaction 1 sets app.tenant_id = 'org_demo_stockroom' to read the demo dataset.
//   - Transaction 2 sets app.tenant_id = <targetOrgId> to write the target company's rows.
//
// Because FORCE ROW LEVEL SECURITY applies to the table owner too, a single INSERT ... SELECT
// across two org_ids would be blocked by USING/WITH CHECK. Two tenant-scoped transactions
// keep the seed script aligned with the exact same RLS boundary as the MCP server.
//
// Usage:
//   npm run db:seed -- <your-org-id>
//   SEED_ORG_ID=<your-org-id> npm run db:seed

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { loadOwnerDatabaseUrl } from "./migrate.mjs";

const DEMO_ORG_ID = "org_demo_stockroom";

export async function seedOrganization(connectionString, targetOrgId) {
  const orgId = targetOrgId?.trim();
  if (!orgId) {
    throw new Error("Provide a target organization ID: npm run db:seed -- <org_id>");
  }
  if (orgId === DEMO_ORG_ID) {
    throw new Error(`Target org_id cannot be "${DEMO_ORG_ID}" (already populated by migrations).`);
  }

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres seed client error:", err.message);
  });

  await client.connect();
  try {
    // Transaction 1: read demo company rows under app.tenant_id = org_demo_stockroom.
    await client.query("BEGIN");
    let demoData;
    try {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [DEMO_ORG_ID]);
      const [customers, categories, products, orders, orderItems, flatSales] = await Promise.all([
        client.query(
          `SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1 ORDER BY customer_id`,
          [DEMO_ORG_ID],
        ),
        client.query(
          `SELECT category_id, name, tax_rate FROM public.categories WHERE org_id = $1 ORDER BY category_id`,
          [DEMO_ORG_ID],
        ),
        client.query(
          `SELECT product_id, category_id, name, catalog_price FROM public.products WHERE org_id = $1 ORDER BY product_id`,
          [DEMO_ORG_ID],
        ),
        client.query(
          `SELECT order_id, customer_id, order_date::text AS order_date, status FROM public.orders WHERE org_id = $1 ORDER BY order_id`,
          [DEMO_ORG_ID],
        ),
        client.query(
          `SELECT order_id, line_number, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1 ORDER BY order_id, line_number`,
          [DEMO_ORG_ID],
        ),
        client.query(
          `SELECT row_id, order_id, order_date::text AS order_date, order_status,
                  customer_id, customer_name, customer_email, customer_city,
                  product_sku, product_name, category_name, category_tax_rate,
                  unit_price, quantity
           FROM staging.flat_sales
           WHERE org_id = $1
           ORDER BY row_id`,
          [DEMO_ORG_ID],
        ),
      ]);
      demoData = {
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

    // Transaction 2: write rows for targetOrgId under app.tenant_id = targetOrgId.
    // Bulk-inserts each table in one round-trip using jsonb_to_recordset.
    await client.query("BEGIN");
    try {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

      const customersRes = await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         SELECT $1, customer_id, name, email, city
         FROM jsonb_to_recordset($2::jsonb)
           AS t(customer_id text, name text, email text, city text)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [orgId, JSON.stringify(demoData.customers)],
      );

      const categoriesRes = await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
         SELECT $1, category_id, name, tax_rate
         FROM jsonb_to_recordset($2::jsonb)
           AS t(category_id text, name text, tax_rate numeric)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [orgId, JSON.stringify(demoData.categories)],
      );

      const productsRes = await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
         SELECT $1, product_id, category_id, name, catalog_price
         FROM jsonb_to_recordset($2::jsonb)
           AS t(product_id text, category_id text, name text, catalog_price numeric)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [orgId, JSON.stringify(demoData.products)],
      );

      const ordersRes = await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         SELECT $1, order_id, customer_id, order_date, status
         FROM jsonb_to_recordset($2::jsonb)
           AS t(order_id text, customer_id text, order_date date, status text)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [orgId, JSON.stringify(demoData.orders)],
      );

      const orderItemsRes = await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         SELECT $1, order_id, line_number, product_id, quantity, unit_price
         FROM jsonb_to_recordset($2::jsonb)
           AS t(order_id text, line_number int, product_id text, quantity int, unit_price numeric)
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
        [orgId, JSON.stringify(demoData.orderItems)],
      );

      const flatRes = await client.query(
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
         )
         ON CONFLICT (org_id, row_id) DO NOTHING`,
        [orgId, JSON.stringify(demoData.flatSales)],
      );

      await client.query("COMMIT");

      return {
        orgId,
        inserted: {
          customers: customersRes.rowCount ?? 0,
          categories: categoriesRes.rowCount ?? 0,
          products: productsRes.rowCount ?? 0,
          orders: ordersRes.rowCount ?? 0,
          order_items: orderItemsRes.rowCount ?? 0,
          staging_flat_sales: flatRes.rowCount ?? 0,
        },
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetOrgId = process.argv[2] || process.env.SEED_ORG_ID;
  const connectionString = loadOwnerDatabaseUrl();
  const result = await seedOrganization(connectionString, targetOrgId);
  console.log(`Seeded company ${result.orgId}:`, JSON.stringify(result.inserted));
}

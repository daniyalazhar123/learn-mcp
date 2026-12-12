// Copies the demo company's sales dataset ('org_demo_stockroom') into a target company
// (org_id) across both staging.flat_sales and the normalized 3NF tables, so your own
// signed-in account can query sales data and compare flat vs. normalized designs.
//
// Usage:
//   npm run db:seed -- <your-org-id>
//   SEED_ORG_ID=<your-org-id> npm run db:seed

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { loadDatabaseUrl } from "./migrate.mjs";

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
    await client.query("BEGIN");

    // 1. Copy normalized 3NF tables in foreign-key dependency order.
    const customersRes = await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const categoriesRes = await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
       SELECT $1, category_id, name, tax_rate
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const productsRes = await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       SELECT $1, product_id, category_id, name, catalog_price
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const ordersRes = await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const orderItemsRes = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    // 2. Copy staging.flat_sales rows using deterministic non-colliding row_ids so
    //    compare_designs works for the target company too.
    const existingFlat = await client.query(
      `SELECT COUNT(*)::int AS count FROM staging.flat_sales WHERE org_id = $1`,
      [orgId],
    );
    let flatInserted = 0;
    if ((existingFlat.rows[0]?.count ?? 0) === 0) {
      const maxRowRes = await client.query(
        `SELECT COALESCE(MAX(row_id), 0)::int AS max_id FROM staging.flat_sales`,
      );
      const offset = Number(maxRowRes.rows[0]?.max_id ?? 0);
      const flatRes = await client.query(
        `INSERT INTO staging.flat_sales (
           row_id, org_id, order_id, order_date, order_status,
           customer_id, customer_name, customer_email, customer_city,
           product_sku, product_name, category_name, category_tax_rate,
           unit_price, quantity
         )
         SELECT
           $1 + ROW_NUMBER() OVER (ORDER BY row_id),
           $2, order_id, order_date, order_status,
           customer_id, customer_name, customer_email, customer_city,
           product_sku, product_name, category_name, category_tax_rate,
           unit_price, quantity
         FROM staging.flat_sales
         WHERE org_id = $3`,
        [offset, orgId, DEMO_ORG_ID],
      );
      flatInserted = flatRes.rowCount ?? 0;
    }

    await client.query("COMMIT");

    return {
      orgId,
      inserted: {
        customers: customersRes.rowCount ?? 0,
        categories: categoriesRes.rowCount ?? 0,
        products: productsRes.rowCount ?? 0,
        orders: ordersRes.rowCount ?? 0,
        order_items: orderItemsRes.rowCount ?? 0,
        staging_flat_sales: flatInserted,
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetOrgId = process.argv[2] || process.env.SEED_ORG_ID;
  const connectionString = loadDatabaseUrl();
  const result = await seedOrganization(connectionString, targetOrgId);
  console.log(`Seeded company ${result.orgId}:`, JSON.stringify(result.inserted));
}

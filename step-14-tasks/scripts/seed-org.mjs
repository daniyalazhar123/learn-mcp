// RLS-aware seeding script for Step 07.
// Copies the demo company's sales dataset ('org_demo_stockroom') into a target company
// (org_id) across both staging.flat_sales and the normalized 3NF tables, plus default
// public.company_settings.
//
// Because migration 0005 enables FORCE ROW LEVEL SECURITY on every table (which applies
// even to the table owner), this script reads demo rows inside a transaction scoped to
// 'org_demo_stockroom' and writes target rows inside a second transaction scoped to
// targetOrgId.
//
// Usage:
//   npm run db:seed -- <org_id>
//   npm run db:seed -- <org_id> --db=enterprise
//   SEED_ORG_ID=<org_id> npm run db:seed

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { getConfigValue, loadTenantDatabaseTargets } from "./migrate.mjs";

const DEMO_ORG_ID = "org_demo_stockroom";

export async function seedOrganization(connectionString, targetOrgId) {
  const orgId = targetOrgId?.trim();
  if (!orgId) {
    throw new Error("Provide a target organization ID: npm run db:seed -- <org_id> [--db=shared|enterprise]");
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
    // Transaction 1: Read demo rows strictly for 'org_demo_stockroom'
    // (explicit WHERE org_id = $1 protects against Neon's neondb_owner having rolbypassrls = true).
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [DEMO_ORG_ID]);
    const customers = await client.query(
      `SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1 ORDER BY customer_id`,
      [DEMO_ORG_ID],
    );
    const categories = await client.query(
      `SELECT category_id, name, tax_rate FROM public.categories WHERE org_id = $1 ORDER BY category_id`,
      [DEMO_ORG_ID],
    );
    const products = await client.query(
      `SELECT product_id, category_id, name, catalog_price FROM public.products WHERE org_id = $1 ORDER BY product_id`,
      [DEMO_ORG_ID],
    );
    const orders = await client.query(
      `SELECT order_id, customer_id, order_date, status FROM public.orders WHERE org_id = $1 ORDER BY order_id`,
      [DEMO_ORG_ID],
    );
    const orderItems = await client.query(
      `SELECT order_id, line_number, product_id, quantity, unit_price
       FROM public.order_items WHERE org_id = $1 ORDER BY order_id, line_number`,
      [DEMO_ORG_ID],
    );
    const flatSales = await client.query(
      `SELECT row_id, order_id, order_date, order_status,
              customer_id, customer_name, customer_email, customer_city,
              product_sku, product_name, category_name, category_tax_rate,
              unit_price, quantity
       FROM staging.flat_sales WHERE org_id = $1 ORDER BY row_id`,
      [DEMO_ORG_ID],
    );
    await client.query("COMMIT");

    // Transaction 2: Insert target company's rows under app.tenant_id = targetOrgId
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

    let customersInserted = 0;
    for (const row of customers.rows) {
      const r = await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [orgId, row.customer_id, row.name, row.email, row.city],
      );
      customersInserted += r.rowCount ?? 0;
    }

    let categoriesInserted = 0;
    for (const row of categories.rows) {
      const r = await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [orgId, row.category_id, row.name, row.tax_rate],
      );
      categoriesInserted += r.rowCount ?? 0;
    }

    let productsInserted = 0;
    for (const row of products.rows) {
      const r = await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [orgId, row.product_id, row.category_id, row.name, row.catalog_price],
      );
      productsInserted += r.rowCount ?? 0;
    }

    let ordersInserted = 0;
    for (const row of orders.rows) {
      const r = await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [orgId, row.order_id, row.customer_id, row.order_date, row.status],
      );
      ordersInserted += r.rowCount ?? 0;
    }

    let orderItemsInserted = 0;
    for (const row of orderItems.rows) {
      const r = await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
        [orgId, row.order_id, row.line_number, row.product_id, row.quantity, row.unit_price],
      );
      orderItemsInserted += r.rowCount ?? 0;
    }

    const existingFlat = await client.query(
      `SELECT COUNT(*)::int AS count FROM staging.flat_sales WHERE org_id = $1`,
      [orgId],
    );
    let flatInserted = 0;
    if ((existingFlat.rows[0]?.count ?? 0) === 0 && flatSales.rows.length > 0) {
      // Deterministic hash offset from orgId avoids row_id collisions across tenants
      // without needing to scan other companies' rows under FORCE ROW LEVEL SECURITY.
      let hash = 0;
      for (let i = 0; i < orgId.length; i++) {
        hash = (hash * 31 + orgId.charCodeAt(i)) % 1_000_000;
      }
      const baseOffset = (hash + 1) * 1000;
      for (let i = 0; i < flatSales.rows.length; i++) {
        const row = flatSales.rows[i];
        const r = await client.query(
          `INSERT INTO staging.flat_sales (
             row_id, org_id, order_id, order_date, order_status,
             customer_id, customer_name, customer_email, customer_city,
             product_sku, product_name, category_name, category_tax_rate,
             unit_price, quantity
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (row_id) DO NOTHING`,
          [
            baseOffset + i + 1,
            orgId,
            row.order_id,
            row.order_date,
            row.order_status,
            row.customer_id,
            row.customer_name,
            row.customer_email,
            row.customer_city,
            row.product_sku,
            row.product_name,
            row.category_name,
            row.category_tax_rate,
            row.unit_price,
            row.quantity,
          ],
        );
        flatInserted += r.rowCount ?? 0;
      }
    }

    await client.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
       VALUES ($1, 'USD', 1, 1000.00)
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId],
    );

    await client.query("COMMIT");

    return {
      orgId,
      inserted: {
        customers: customersInserted,
        categories: categoriesInserted,
        products: productsInserted,
        orders: ordersInserted,
        order_items: orderItemsInserted,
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
  const args = process.argv.slice(2);
  const dbFlag = args.find((a) => a.startsWith("--db="))?.slice("--db=".length) || "shared";
  const targetOrgId = args.find((a) => !a.startsWith("--")) || process.env.SEED_ORG_ID;

  let connectionString = "";
  if (dbFlag === "enterprise") {
    connectionString = getConfigValue("ENTERPRISE_OWNER_DATABASE_URL");
  } else if (dbFlag === "shared") {
    connectionString = getConfigValue("SHARED_OWNER_DATABASE_URL");
  }
  if (!connectionString) {
    const targets = loadTenantDatabaseTargets();
    const matched = targets.find((t) => t.name === dbFlag) ?? targets[0];
    connectionString = matched.connectionString;
  }

  const result = await seedOrganization(connectionString, targetOrgId);
  console.log(`Seeded company ${result.orgId} on [${dbFlag}]:`, JSON.stringify(result.inserted));
}

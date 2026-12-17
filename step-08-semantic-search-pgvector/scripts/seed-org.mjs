// RLS-aware seeding script for Step 08.
// Copies the demo company's sales dataset ('org_demo_stockroom') into a target company
// (org_id) across both staging.flat_sales and the normalized 3NF tables, plus default
// public.company_settings.
//
// Uses explicit `WHERE org_id = $1` on every source query (so an owner role with
// BYPASSRLS on Neon still reads ONLY 'org_demo_stockroom') and sequential queries on pg.Client.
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

  const client = new Client({ connectionString, connectionTimeoutMillis: 20000 });
  client.on("error", (err) => {
    console.error("Postgres seed client error:", err.message);
  });

  await client.connect();
  try {
    // Transaction 1: Read demo rows strictly filtered to org_id = 'org_demo_stockroom'
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [DEMO_ORG_ID]);

    const customers = await client.query(
      `SELECT customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $1
       ORDER BY customer_id`,
      [DEMO_ORG_ID],
    );
    const categories = await client.query(
      `SELECT category_id, name, tax_rate
       FROM public.categories
       WHERE org_id = $1
       ORDER BY category_id`,
      [DEMO_ORG_ID],
    );
    const products = await client.query(
      `SELECT product_id, category_id, name, catalog_price,
              COALESCE(description, '') AS description,
              description_embedding::text AS description_embedding
       FROM public.products
       WHERE org_id = $1
       ORDER BY product_id`,
      [DEMO_ORG_ID],
    );
    const orders = await client.query(
      `SELECT order_id, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $1
       ORDER BY order_id`,
      [DEMO_ORG_ID],
    );
    const orderItems = await client.query(
      `SELECT order_id, line_number, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $1
       ORDER BY order_id, line_number`,
      [DEMO_ORG_ID],
    );
    const flatSales = await client.query(
      `SELECT row_id, order_id, order_date, order_status,
              customer_id, customer_name, customer_email, customer_city,
              product_sku, product_name, category_name, category_tax_rate,
              unit_price, quantity
       FROM staging.flat_sales
       WHERE org_id = $1
       ORDER BY row_id`,
      [DEMO_ORG_ID],
    );
    await client.query("COMMIT");

    // Transaction 2: Batch-insert target company's rows under app.tenant_id = targetOrgId
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

    let customersInserted = 0;
    if (customers.rows.length > 0) {
      const r = await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         SELECT $1, u.customer_id, u.name, u.email, u.city
         FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
           AS u(customer_id, name, email, city)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [
          orgId,
          customers.rows.map((r) => r.customer_id),
          customers.rows.map((r) => r.name),
          customers.rows.map((r) => r.email),
          customers.rows.map((r) => r.city),
        ],
      );
      customersInserted = r.rowCount ?? 0;
    }

    let categoriesInserted = 0;
    if (categories.rows.length > 0) {
      const r = await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
         SELECT $1, u.category_id, u.name, u.tax_rate
         FROM UNNEST($2::text[], $3::text[], $4::numeric[])
           AS u(category_id, name, tax_rate)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [
          orgId,
          categories.rows.map((r) => r.category_id),
          categories.rows.map((r) => r.name),
          categories.rows.map((r) => r.tax_rate),
        ],
      );
      categoriesInserted = r.rowCount ?? 0;
    }

    let productsInserted = 0;
    if (products.rows.length > 0) {
      const r = await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description, description_embedding)
         SELECT $1, u.product_id, u.category_id, u.name, u.catalog_price, u.description, u.description_embedding::vector
         FROM UNNEST($2::text[], $3::text[], $4::text[], $5::numeric[], $6::text[], $7::text[])
           AS u(product_id, category_id, name, catalog_price, description, description_embedding)
         ON CONFLICT (org_id, product_id)
         DO UPDATE SET
           description = CASE
             WHEN trim(public.products.description) = '' THEN EXCLUDED.description
             ELSE public.products.description
           END,
           description_embedding = COALESCE(public.products.description_embedding, EXCLUDED.description_embedding)`,
        [
          orgId,
          products.rows.map((r) => r.product_id),
          products.rows.map((r) => r.category_id),
          products.rows.map((r) => r.name),
          products.rows.map((r) => r.catalog_price),
          products.rows.map((r) => r.description ?? ""),
          products.rows.map((r) => r.description_embedding ?? null),
        ],
      );
      productsInserted = r.rowCount ?? 0;
    }

    let ordersInserted = 0;
    if (orders.rows.length > 0) {
      const r = await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         SELECT $1, u.order_id, u.customer_id, u.order_date::date, u.status
         FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
           AS u(order_id, customer_id, order_date, status)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [
          orgId,
          orders.rows.map((r) => r.order_id),
          orders.rows.map((r) => r.customer_id),
          orders.rows.map((r) =>
            r.order_date instanceof Date ? r.order_date.toISOString().slice(0, 10) : String(r.order_date),
          ),
          orders.rows.map((r) => r.status),
        ],
      );
      ordersInserted = r.rowCount ?? 0;
    }

    let orderItemsInserted = 0;
    if (orderItems.rows.length > 0) {
      const r = await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         SELECT $1, u.order_id, u.line_number, u.product_id, u.quantity, u.unit_price
         FROM UNNEST($2::text[], $3::int[], $4::text[], $5::int[], $6::numeric[])
           AS u(order_id, line_number, product_id, quantity, unit_price)
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
        [
          orgId,
          orderItems.rows.map((r) => r.order_id),
          orderItems.rows.map((r) => Number(r.line_number)),
          orderItems.rows.map((r) => r.product_id),
          orderItems.rows.map((r) => Number(r.quantity)),
          orderItems.rows.map((r) => r.unit_price),
        ],
      );
      orderItemsInserted = r.rowCount ?? 0;
    }

    const existingFlat = await client.query(
      `SELECT COUNT(*)::int AS count FROM staging.flat_sales WHERE org_id = $1`,
      [orgId],
    );
    let flatInserted = 0;
    if ((existingFlat.rows[0]?.count ?? 0) === 0 && flatSales.rows.length > 0) {
      let hash = 0;
      for (let i = 0; i < orgId.length; i++) {
        hash = (hash * 31 + orgId.charCodeAt(i)) % 1_000_000;
      }
      const baseOffset = (hash + 1) * 1000;
      const r = await client.query(
        `INSERT INTO staging.flat_sales (
           row_id, org_id, order_id, order_date, order_status,
           customer_id, customer_name, customer_email, customer_city,
           product_sku, product_name, category_name, category_tax_rate,
           unit_price, quantity
         )
         SELECT
           u.row_id, $1, u.order_id, u.order_date::date, u.order_status,
           u.customer_id, u.customer_name, u.customer_email, u.customer_city,
           u.product_sku, u.product_name, u.category_name, u.category_tax_rate,
           u.unit_price, u.quantity
         FROM UNNEST(
           $2::int[], $3::text[], $4::text[], $5::text[],
           $6::text[], $7::text[], $8::text[], $9::text[],
           $10::text[], $11::text[], $12::text[], $13::numeric[],
           $14::numeric[], $15::int[]
         ) AS u(
           row_id, order_id, order_date, order_status,
           customer_id, customer_name, customer_email, customer_city,
           product_sku, product_name, category_name, category_tax_rate,
           unit_price, quantity
         )
         ON CONFLICT (row_id) DO NOTHING`,
        [
          orgId,
          flatSales.rows.map((_, i) => baseOffset + i + 1),
          flatSales.rows.map((r) => r.order_id),
          flatSales.rows.map((r) =>
            r.order_date instanceof Date ? r.order_date.toISOString().slice(0, 10) : String(r.order_date),
          ),
          flatSales.rows.map((r) => r.order_status),
          flatSales.rows.map((r) => r.customer_id),
          flatSales.rows.map((r) => r.customer_name),
          flatSales.rows.map((r) => r.customer_email),
          flatSales.rows.map((r) => r.customer_city),
          flatSales.rows.map((r) => r.product_sku),
          flatSales.rows.map((r) => r.product_name),
          flatSales.rows.map((r) => r.category_name),
          flatSales.rows.map((r) => r.category_tax_rate),
          flatSales.rows.map((r) => r.unit_price),
          flatSales.rows.map((r) => Number(r.quantity)),
        ],
      );
      flatInserted = r.rowCount ?? 0;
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

-- Migration 0002: First Normal Form (1NF) — Atomic values and no repeating groups.
--
-- Rule for 1NF:
-- Every column holds a single atomic value (no comma-separated lists or repeating groups),
-- and every row is uniquely identified by a primary key.
--
-- Columns in staging.flat_sales that break 1NF:
--   - product_sku, product_name, category_name (rows 7, 25, and 39 pack two products into
--     comma-separated strings, and bundle both products' unit prices into one unit_price).
--
-- What this migration does:
-- Creates staging.sales_1nf with composite key (org_id, order_id, line_number) and splits
-- the 3 bundled multi-product rows into individual atomic order lines while copying all
-- already-atomic rows verbatim.

CREATE TABLE staging.sales_1nf (
  org_id            TEXT NOT NULL,
  order_id          TEXT NOT NULL,
  line_number       INTEGER NOT NULL CHECK (line_number > 0),
  order_date        DATE NOT NULL,
  order_status      TEXT NOT NULL,
  customer_id       TEXT NOT NULL,
  customer_name     TEXT NOT NULL,
  customer_email    TEXT NOT NULL,
  customer_city     TEXT NOT NULL,
  product_sku       TEXT NOT NULL,
  product_name      TEXT NOT NULL,
  category_name     TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 4) NOT NULL,
  unit_price        NUMERIC(10, 2) NOT NULL,
  quantity          INTEGER NOT NULL,
  PRIMARY KEY (org_id, order_id, line_number)
);

-- Expand comma-separated rows into atomic items using explicit per-SKU prices/tax rates
-- so every row in staging.sales_1nf represents exactly one product on one order line.
WITH expanded AS (
  -- 1) Already-atomic rows (no comma in product_sku)
  SELECT
    org_id,
    order_id,
    row_id AS sort_key,
    1 AS sub_line,
    order_date,
    order_status,
    customer_id,
    customer_name,
    customer_email,
    customer_city,
    trim(product_sku) AS product_sku,
    trim(product_name) AS product_name,
    trim(category_name) AS category_name,
    category_tax_rate,
    unit_price,
    quantity
  FROM staging.flat_sales
  WHERE position(',' IN product_sku) = 0

  UNION ALL

  -- 2) Multi-product cells split into atomic rows, preserving exact per-item unit price and tax rate
  SELECT
    f.org_id,
    f.order_id,
    f.row_id AS sort_key,
    item.pos::INTEGER AS sub_line,
    f.order_date,
    f.order_status,
    f.customer_id,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    trim(item.sku) AS product_sku,
    trim(item.pname) AS product_name,
    trim(item.cname) AS category_name,
    CASE trim(item.cname)
      WHEN 'Packaging'          THEN 0.0800::NUMERIC(5, 4)
      WHEN 'Office Supplies'    THEN 0.0700::NUMERIC(5, 4)
      WHEN 'Warehouse Gear'     THEN 0.0850::NUMERIC(5, 4)
      WHEN 'Breakroom & Pantry' THEN 0.0500::NUMERIC(5, 4)
      ELSE f.category_tax_rate
    END AS category_tax_rate,
    CASE trim(item.sku)
      WHEN 'SKU-101' THEN 42.00::NUMERIC(10, 2)
      WHEN 'SKU-102' THEN CASE WHEN f.order_date < DATE '2025-07-01' THEN 18.00 ELSE 21.00 END::NUMERIC(10, 2)
      WHEN 'SKU-103' THEN 14.50::NUMERIC(10, 2)
      WHEN 'SKU-201' THEN 54.00::NUMERIC(10, 2)
      WHEN 'SKU-401' THEN 68.00::NUMERIC(10, 2)
      ELSE f.unit_price
    END AS unit_price,
    f.quantity
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(
    string_to_array(f.product_sku, ','),
    string_to_array(f.product_name, ','),
    string_to_array(f.category_name, ',')
  ) WITH ORDINALITY AS item(sku, pname, cname, pos)
  WHERE position(',' IN f.product_sku) > 0
),
numbered AS (
  SELECT
    org_id,
    order_id,
    ROW_NUMBER() OVER (PARTITION BY org_id, order_id ORDER BY sort_key, sub_line)::INTEGER AS line_number,
    order_date,
    order_status,
    customer_id,
    customer_name,
    customer_email,
    customer_city,
    product_sku,
    product_name,
    category_name,
    category_tax_rate,
    unit_price,
    quantity
  FROM expanded
)
INSERT INTO staging.sales_1nf (
  org_id, order_id, line_number, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, category_tax_rate,
  unit_price, quantity
)
SELECT
  org_id, order_id, line_number, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, category_tax_rate,
  unit_price, quantity
FROM numbered;

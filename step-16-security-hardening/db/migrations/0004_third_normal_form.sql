-- Migration 0004: Third Normal Form (3NF) — Production multi-tenant sales schema.
--
-- Rule for 3NF:
-- The table is in 2NF, and no non-key column depends on another non-key column
-- (no transitive dependencies). Each fact lives in one place.
--
-- Columns in staging.orders_2nf / staging.order_lines_2nf that break 3NF:
--   - In orders_2nf: customer_name, customer_email, customer_city depend on customer_id,
--     not on order_id -> move to public.customers.
--   - In order_lines_2nf: product_name and category_name depend on product_sku,
--     not on (order_id, line_number) -> move to public.products.
--   - In order_lines_2nf: category_tax_rate depends on category_name -> move to public.categories.
--
-- Deliberate copy on purpose:
--   - public.order_items.unit_price intentionally stays on each order line alongside
--     public.products.catalog_price. A product's catalog price changes over time (SKU-102
--     went from $18.00 to $21.00 in July 2025), and historical invoices must preserve the
--     price charged at the time of sale.
--
-- Multi-tenant key design (book lesson 19.7):
--   - Every table includes org_id in its PRIMARY KEY and in every FOREIGN KEY, so the
--     database itself makes cross-tenant foreign-key references impossible.

CREATE TABLE public.customers (
  org_id      TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  customer_id TEXT NOT NULL CHECK (length(trim(customer_id)) > 0),
  name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email       TEXT NOT NULL CHECK (position('@' IN email) > 1),
  city        TEXT NOT NULL CHECK (length(trim(city)) > 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id      TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  category_id TEXT NOT NULL CHECK (length(trim(category_id)) > 0),
  name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
  tax_rate    NUMERIC(5, 4) NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 1),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id        TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  product_id    TEXT NOT NULL CHECK (length(trim(product_id)) > 0),
  category_id   TEXT NOT NULL CHECK (length(trim(category_id)) > 0),
  name          TEXT NOT NULL CHECK (length(trim(name)) > 0),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
    ON DELETE RESTRICT
);

CREATE TABLE public.orders (
  org_id      TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  order_id    TEXT NOT NULL CHECK (length(trim(order_id)) > 0),
  customer_id TEXT NOT NULL CHECK (length(trim(customer_id)) > 0),
  order_date  DATE NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('completed', 'shipped', 'pending', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
    ON DELETE RESTRICT
);

CREATE TABLE public.order_items (
  org_id      TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  order_id    TEXT NOT NULL CHECK (length(trim(order_id)) > 0),
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id  TEXT NOT NULL CHECK (length(trim(product_id)) > 0),
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  -- Copy on purpose: sale price at order time, independent of future catalog_price updates.
  unit_price  NUMERIC(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE RESTRICT
);

CREATE INDEX orders_org_date_idx ON public.orders (org_id, order_date);
CREATE INDEX orders_org_customer_idx ON public.orders (org_id, customer_id);
CREATE INDEX order_items_org_product_idx ON public.order_items (org_id, product_id);
CREATE INDEX products_org_category_idx ON public.products (org_id, category_id);

-- 1) Populate customers using each customer's latest order to resolve conflicting addresses
--    (for example, Northwind Grocers' move from Seattle to Portland in July 2025).
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_id, order_date DESC, order_id DESC;

-- 2) Populate categories with stable category_ids and one authoritative tax_rate per category.
INSERT INTO public.categories (org_id, category_id, name, tax_rate)
SELECT DISTINCT ON (org_id, category_name)
  org_id,
  CASE category_name
    WHEN 'Packaging'          THEN 'CAT-PKG'
    WHEN 'Office Supplies'    THEN 'CAT-OFF'
    WHEN 'Warehouse Gear'     THEN 'CAT-WH'
    WHEN 'Breakroom & Pantry' THEN 'CAT-PAN'
    ELSE 'CAT-' || upper(substr(md5(category_name), 1, 6))
  END AS category_id,
  category_name,
  category_tax_rate
FROM staging.order_lines_2nf
ORDER BY org_id, category_name;

-- 3) Populate products using the latest order per SKU to pick the canonical product name
--    and current catalog_price (SKU-102 -> "Thermal Shipping Labels (500-pack)", $21.00).
INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
SELECT DISTINCT ON (l.org_id, l.product_sku)
  l.org_id,
  l.product_sku AS product_id,
  c.category_id,
  l.product_name AS name,
  l.unit_price AS catalog_price
FROM staging.order_lines_2nf l
INNER JOIN staging.orders_2nf o
  ON o.org_id = l.org_id AND o.order_id = l.order_id
INNER JOIN public.categories c
  ON c.org_id = l.org_id AND c.name = l.category_name
ORDER BY l.org_id, l.product_sku, o.order_date DESC, o.order_id DESC, l.line_number DESC;

-- 4) Populate orders (only order-level facts; customer attributes live in public.customers).
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
  org_id,
  order_id,
  customer_id,
  order_date,
  order_status
FROM staging.orders_2nf;

-- 5) Populate order_items, preserving each line's historical unit_price at time of sale.
INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
SELECT
  org_id,
  order_id,
  line_number,
  product_sku AS product_id,
  quantity,
  unit_price
FROM staging.order_lines_2nf;

-- 6) Demonstrate that the insert anomaly is solved in 3NF: add a new category and a new
--    catalog product that have ZERO orders yet (impossible in staging.flat_sales).
INSERT INTO public.categories (org_id, category_id, name, tax_rate)
VALUES ('org_demo_stockroom', 'CAT-COLD', 'Cold Chain', 0.0800);

INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
VALUES ('org_demo_stockroom', 'SKU-501', 'CAT-COLD', 'Insulated Thermal Liner (20pk)', 64.00);

-- Migration 0003: Second Normal Form (2NF) — Remove partial dependencies on a composite key.
--
-- Rule for 2NF:
-- The table is in 1NF, and every non-key column depends on the WHOLE primary key,
-- not just part of it.
--
-- Columns in staging.sales_1nf that break 2NF:
-- The primary key is (org_id, order_id, line_number), yet these columns depend only on
-- (org_id, order_id) and repeat on every line of the same order:
--   - order_date, order_status, customer_id, customer_name, customer_email, customer_city.
--
-- What this migration does:
-- Splits staging.sales_1nf into:
--   1. staging.orders_2nf      — keyed by (org_id, order_id)
--   2. staging.order_lines_2nf — keyed by (org_id, order_id, line_number), referencing orders_2nf.

CREATE TABLE staging.orders_2nf (
  org_id         TEXT NOT NULL,
  order_id       TEXT NOT NULL,
  order_date     DATE NOT NULL,
  order_status   TEXT NOT NULL,
  customer_id    TEXT NOT NULL,
  customer_name  TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city  TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.order_lines_2nf (
  org_id            TEXT NOT NULL,
  order_id          TEXT NOT NULL,
  line_number       INTEGER NOT NULL CHECK (line_number > 0),
  product_sku       TEXT NOT NULL,
  product_name      TEXT NOT NULL,
  category_name     TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 4) NOT NULL,
  unit_price        NUMERIC(10, 2) NOT NULL,
  quantity          INTEGER NOT NULL,
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES staging.orders_2nf (org_id, order_id)
    ON DELETE CASCADE
);

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_number ASC;

INSERT INTO staging.order_lines_2nf (
  org_id, order_id, line_number,
  product_sku, product_name, category_name, category_tax_rate,
  unit_price, quantity
)
SELECT
  org_id,
  order_id,
  line_number,
  product_sku,
  product_name,
  category_name,
  category_tax_rate,
  unit_price,
  quantity
FROM staging.sales_1nf;

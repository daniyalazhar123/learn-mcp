-- Migration 0001: Load the raw, unnormalized sales spreadsheet into staging.flat_sales.
--
-- Why this table exists:
-- Stockroom's customers send a year of sales history as one flat spreadsheet (one row per
-- order line, repeating customer details, product details, and category tax rates on every
-- row). Loading it into `staging.flat_sales` lets us demonstrate real anomalies before
-- normalizing step by step to 1NF, 2NF, and 3NF:
--   1. 1NF violation (repeating groups): rows 7, 25, and 41 pack two products into one cell.
--   2. Update anomaly (customer city): Northwind Grocers (CUST-001) moved from Seattle to
--      Portland in July 2025, leaving old rows with Seattle and new rows with Portland.
--   3. Update anomaly (product rename & price drift): SKU-102 was renamed from
--      "Thermal Shipping Labels (500ct)" ($18.00) to "Thermal Shipping Labels (500-pack)"
--      ($21.00) mid-year, splitting one SKU across two product names.
--   4. Insert anomaly: you cannot add a new category or product without creating a fake order.
--   5. Delete anomaly: Harbor Books (CUST-008) has only one cancelled order; deleting that
--      order row erases Harbor Books's email and city from the database.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id            INTEGER PRIMARY KEY,
  org_id            TEXT NOT NULL,
  order_id          TEXT NOT NULL,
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
  quantity          INTEGER NOT NULL
);

INSERT INTO staging.flat_sales (
  row_id, org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_sku, product_name, category_name, category_tax_rate,
  unit_price, quantity
) VALUES
  -- January 2025
  (1,  'org_demo_stockroom', 'ORD-2025-001', '2025-01-08', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Seattle',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 10),
  (2,  'org_demo_stockroom', 'ORD-2025-001', '2025-01-08', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Seattle',
       'SKU-102', 'Thermal Shipping Labels (500ct)', 'Packaging', 0.0800, 18.00, 8),
  (3,  'org_demo_stockroom', 'ORD-2025-002', '2025-01-19', 'completed',
       'CUST-002', 'Pinecrest Hardware', 'purchasing@pinecresthardware.example', 'Denver',
       'SKU-301', 'Handheld Barcode Scanner', 'Warehouse Gear', 0.0850, 129.00, 3),
  (4,  'org_demo_stockroom', 'ORD-2025-003', '2025-01-27', 'completed',
       'CUST-003', 'Metro Coffee Roasters', 'supply@metrocoffee.example', 'Austin',
       'SKU-401', 'Whole-Bean Espresso (5lb Bag)', 'Breakroom & Pantry', 0.0500, 68.00, 6),

  -- February 2025
  (5,  'org_demo_stockroom', 'ORD-2025-004', '2025-02-05', 'completed',
       'CUST-004', 'Redwood Pharmacy', 'ops@redwoodpharmacy.example', 'Seattle',
       'SKU-201', 'Copy Paper Ream (Case of 10)', 'Office Supplies', 0.0700, 54.00, 5),
  (6,  'org_demo_stockroom', 'ORD-2025-004', '2025-02-05', 'completed',
       'CUST-004', 'Redwood Pharmacy', 'ops@redwoodpharmacy.example', 'Seattle',
       'SKU-202', 'Refillable Gel Pens (24pk)', 'Office Supplies', 0.0700, 16.00, 10),
  -- 1NF VIOLATION #1: two products stuffed into single comma-separated cells
  (7,  'org_demo_stockroom', 'ORD-2025-005', '2025-02-18', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Seattle',
       'SKU-101, SKU-103', 'Heavy-Duty Shipping Boxes (25pk), Packing Tape Roll (6pk)',
       'Packaging, Packaging', 0.0800, 56.50, 4),
  (8,  'org_demo_stockroom', 'ORD-2025-006', '2025-02-24', 'completed',
       'CUST-005', 'Bayside Apparel', 'warehouse@baysideapparel.example', 'Chicago',
       'SKU-302', 'Steel Pallet Strapping Kit', 'Warehouse Gear', 0.0850, 95.00, 4),

  -- March 2025
  (9,  'org_demo_stockroom', 'ORD-2025-007', '2025-03-04', 'completed',
       'CUST-006', 'Summit Electronics', 'buyer@summitelectronics.example', 'Denver',
       'SKU-301', 'Handheld Barcode Scanner', 'Warehouse Gear', 0.0850, 129.00, 5),
  (10, 'org_demo_stockroom', 'ORD-2025-007', '2025-03-04', 'completed',
       'CUST-006', 'Summit Electronics', 'buyer@summitelectronics.example', 'Denver',
       'SKU-102', 'Thermal Shipping Labels (500ct)', 'Packaging', 0.0800, 18.00, 12),
  (11, 'org_demo_stockroom', 'ORD-2025-008', '2025-03-17', 'completed',
       'CUST-007', 'Oakridge Bakery', 'orders@oakridgebakery.example', 'Portland',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 12),
  (12, 'org_demo_stockroom', 'ORD-2025-009', '2025-03-28', 'completed',
       'CUST-002', 'Pinecrest Hardware', 'purchasing@pinecresthardware.example', 'Denver',
       'SKU-103', 'Packing Tape Roll (6pk)', 'Packaging', 0.0800, 14.50, 20),

  -- April 2025
  (13, 'org_demo_stockroom', 'ORD-2025-010', '2025-04-06', 'completed',
       'CUST-003', 'Metro Coffee Roasters', 'supply@metrocoffee.example', 'Austin',
       'SKU-401', 'Whole-Bean Espresso (5lb Bag)', 'Breakroom & Pantry', 0.0500, 68.00, 8),
  (14, 'org_demo_stockroom', 'ORD-2025-010', '2025-04-06', 'completed',
       'CUST-003', 'Metro Coffee Roasters', 'supply@metrocoffee.example', 'Austin',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 6),
  (15, 'org_demo_stockroom', 'ORD-2025-011', '2025-04-19', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Seattle',
       'SKU-102', 'Thermal Shipping Labels (500ct)', 'Packaging', 0.0800, 18.00, 15),
  (16, 'org_demo_stockroom', 'ORD-2025-012', '2025-04-29', 'completed',
       'CUST-004', 'Redwood Pharmacy', 'ops@redwoodpharmacy.example', 'Seattle',
       'SKU-201', 'Copy Paper Ream (Case of 10)', 'Office Supplies', 0.0700, 54.00, 7),

  -- May 2025
  (17, 'org_demo_stockroom', 'ORD-2025-013', '2025-05-09', 'completed',
       'CUST-005', 'Bayside Apparel', 'warehouse@baysideapparel.example', 'Chicago',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 15),
  (18, 'org_demo_stockroom', 'ORD-2025-013', '2025-05-09', 'completed',
       'CUST-005', 'Bayside Apparel', 'warehouse@baysideapparel.example', 'Chicago',
       'SKU-103', 'Packing Tape Roll (6pk)', 'Packaging', 0.0800, 14.50, 15),
  (19, 'org_demo_stockroom', 'ORD-2025-014', '2025-05-21', 'completed',
       'CUST-006', 'Summit Electronics', 'buyer@summitelectronics.example', 'Denver',
       'SKU-302', 'Steel Pallet Strapping Kit', 'Warehouse Gear', 0.0850, 95.00, 6),

  -- June 2025
  (20, 'org_demo_stockroom', 'ORD-2025-015', '2025-06-03', 'completed',
       'CUST-007', 'Oakridge Bakery', 'orders@oakridgebakery.example', 'Portland',
       'SKU-401', 'Whole-Bean Espresso (5lb Bag)', 'Breakroom & Pantry', 0.0500, 68.00, 5),
  (21, 'org_demo_stockroom', 'ORD-2025-016', '2025-06-15', 'completed',
       'CUST-002', 'Pinecrest Hardware', 'purchasing@pinecresthardware.example', 'Denver',
       'SKU-301', 'Handheld Barcode Scanner', 'Warehouse Gear', 0.0850, 129.00, 4),
  (22, 'org_demo_stockroom', 'ORD-2025-016', '2025-06-15', 'completed',
       'CUST-002', 'Pinecrest Hardware', 'purchasing@pinecresthardware.example', 'Denver',
       'SKU-102', 'Thermal Shipping Labels (500ct)', 'Packaging', 0.0800, 18.00, 10),

  -- July 2025
  -- UPDATE ANOMALY: CUST-001 moved to Portland, and SKU-102 was renamed + raised to $21.00
  (23, 'org_demo_stockroom', 'ORD-2025-017', '2025-07-04', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-102', 'Thermal Shipping Labels (500-pack)', 'Packaging', 0.0800, 21.00, 14),
  (24, 'org_demo_stockroom', 'ORD-2025-017', '2025-07-04', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 12),
  -- 1NF VIOLATION #2: two products from two DIFFERENT categories in one cell
  (25, 'org_demo_stockroom', 'ORD-2025-018', '2025-07-14', 'completed',
       'CUST-003', 'Metro Coffee Roasters', 'supply@metrocoffee.example', 'Austin',
       'SKU-401, SKU-201', 'Whole-Bean Espresso (5lb Bag), Copy Paper Ream (Case of 10)',
       'Breakroom & Pantry, Office Supplies', 0.0500, 122.00, 2),
  (26, 'org_demo_stockroom', 'ORD-2025-019', '2025-07-26', 'completed',
       'CUST-004', 'Redwood Pharmacy', 'ops@redwoodpharmacy.example', 'Seattle',
       'SKU-202', 'Refillable Gel Pens (24pk)', 'Office Supplies', 0.0700, 16.00, 18),

  -- August 2025
  (27, 'org_demo_stockroom', 'ORD-2025-020', '2025-08-07', 'completed',
       'CUST-006', 'Summit Electronics', 'buyer@summitelectronics.example', 'Denver',
       'SKU-301', 'Handheld Barcode Scanner', 'Warehouse Gear', 0.0850, 129.00, 6),
  (28, 'org_demo_stockroom', 'ORD-2025-021', '2025-08-19', 'completed',
       'CUST-005', 'Bayside Apparel', 'warehouse@baysideapparel.example', 'Chicago',
       'SKU-102', 'Thermal Shipping Labels (500-pack)', 'Packaging', 0.0800, 21.00, 20),
  (29, 'org_demo_stockroom', 'ORD-2025-021', '2025-08-19', 'completed',
       'CUST-005', 'Bayside Apparel', 'warehouse@baysideapparel.example', 'Chicago',
       'SKU-103', 'Packing Tape Roll (6pk)', 'Packaging', 0.0800, 14.50, 12),
  (30, 'org_demo_stockroom', 'ORD-2025-022', '2025-08-29', 'completed',
       'CUST-007', 'Oakridge Bakery', 'orders@oakridgebakery.example', 'Portland',
       'SKU-201', 'Copy Paper Ream (Case of 10)', 'Office Supplies', 0.0700, 54.00, 4),

  -- September 2025
  (31, 'org_demo_stockroom', 'ORD-2025-023', '2025-09-05', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-302', 'Steel Pallet Strapping Kit', 'Warehouse Gear', 0.0850, 95.00, 5),
  (32, 'org_demo_stockroom', 'ORD-2025-023', '2025-09-05', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-103', 'Packing Tape Roll (6pk)', 'Packaging', 0.0800, 14.50, 16),
  (33, 'org_demo_stockroom', 'ORD-2025-024', '2025-09-18', 'completed',
       'CUST-003', 'Metro Coffee Roasters', 'supply@metrocoffee.example', 'Austin',
       'SKU-401', 'Whole-Bean Espresso (5lb Bag)', 'Breakroom & Pantry', 0.0500, 68.00, 10),
  (34, 'org_demo_stockroom', 'ORD-2025-025', '2025-09-27', 'cancelled',
       'CUST-004', 'Redwood Pharmacy', 'ops@redwoodpharmacy.example', 'Seattle',
       'SKU-301', 'Handheld Barcode Scanner', 'Warehouse Gear', 0.0850, 129.00, 2),

  -- October 2025
  (35, 'org_demo_stockroom', 'ORD-2025-026', '2025-10-08', 'completed',
       'CUST-002', 'Pinecrest Hardware', 'purchasing@pinecresthardware.example', 'Denver',
       'SKU-302', 'Steel Pallet Strapping Kit', 'Warehouse Gear', 0.0850, 95.00, 8),
  (36, 'org_demo_stockroom', 'ORD-2025-026', '2025-10-08', 'completed',
       'CUST-002', 'Pinecrest Hardware', 'purchasing@pinecresthardware.example', 'Denver',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 10),
  (37, 'org_demo_stockroom', 'ORD-2025-027', '2025-10-16', 'completed',
       'CUST-006', 'Summit Electronics', 'buyer@summitelectronics.example', 'Denver',
       'SKU-102', 'Thermal Shipping Labels (500-pack)', 'Packaging', 0.0800, 21.00, 25),
  (38, 'org_demo_stockroom', 'ORD-2025-028', '2025-10-28', 'completed',
       'CUST-007', 'Oakridge Bakery', 'orders@oakridgebakery.example', 'Portland',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 14),

  -- November 2025
  -- 1NF VIOLATION #3: two products packed into one cell
  (39, 'org_demo_stockroom', 'ORD-2025-029', '2025-11-06', 'completed',
       'CUST-005', 'Bayside Apparel', 'warehouse@baysideapparel.example', 'Chicago',
       'SKU-101, SKU-102', 'Heavy-Duty Shipping Boxes (25pk), Thermal Shipping Labels (500-pack)',
       'Packaging, Packaging', 0.0800, 63.00, 5),
  (40, 'org_demo_stockroom', 'ORD-2025-030', '2025-11-17', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 18),
  (41, 'org_demo_stockroom', 'ORD-2025-030', '2025-11-17', 'completed',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-201', 'Copy Paper Ream (Case of 10)', 'Office Supplies', 0.0700, 54.00, 6),
  (42, 'org_demo_stockroom', 'ORD-2025-031', '2025-11-25', 'shipped',
       'CUST-003', 'Metro Coffee Roasters', 'supply@metrocoffee.example', 'Austin',
       'SKU-401', 'Whole-Bean Espresso (5lb Bag)', 'Breakroom & Pantry', 0.0500, 68.00, 12),

  -- December 2025
  (43, 'org_demo_stockroom', 'ORD-2025-032', '2025-12-03', 'shipped',
       'CUST-006', 'Summit Electronics', 'buyer@summitelectronics.example', 'Denver',
       'SKU-301', 'Handheld Barcode Scanner', 'Warehouse Gear', 0.0850, 129.00, 7),
  (44, 'org_demo_stockroom', 'ORD-2025-032', '2025-12-03', 'shipped',
       'CUST-006', 'Summit Electronics', 'buyer@summitelectronics.example', 'Denver',
       'SKU-102', 'Thermal Shipping Labels (500-pack)', 'Packaging', 0.0800, 21.00, 30),
  (45, 'org_demo_stockroom', 'ORD-2025-033', '2025-12-11', 'pending',
       'CUST-002', 'Pinecrest Hardware', 'purchasing@pinecresthardware.example', 'Denver',
       'SKU-202', 'Refillable Gel Pens (24pk)', 'Office Supplies', 0.0700, 16.00, 25),
  -- DELETE ANOMALY: Harbor Books (CUST-008) appears ONLY on this single cancelled order
  (46, 'org_demo_stockroom', 'ORD-2025-034', '2025-12-14', 'cancelled',
       'CUST-008', 'Harbor Books', 'hello@harborbooks.example', 'Boston',
       'SKU-201', 'Copy Paper Ream (Case of 10)', 'Office Supplies', 0.0700, 54.00, 3),
  (47, 'org_demo_stockroom', 'ORD-2025-035', '2025-12-20', 'shipped',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-101', 'Heavy-Duty Shipping Boxes (25pk)', 'Packaging', 0.0800, 42.00, 20),
  (48, 'org_demo_stockroom', 'ORD-2025-035', '2025-12-20', 'shipped',
       'CUST-001', 'Northwind Grocers', 'orders@northwindgrocers.example', 'Portland',
       'SKU-102', 'Thermal Shipping Labels (500-pack)', 'Packaging', 0.0800, 21.00, 20);

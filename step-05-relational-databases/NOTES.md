# Step 05: Relational Databases and Normal Forms with Neon

- **Live `/mcp` URL:** https://learn-mcp-step-05.smartydaniazhar234.workers.dev/mcp

## Done when

Done when `learn-mcp-step-05` keeps Better Auth OAuth 2.1 on its own D1 database (`learn-mcp-step-05-auth`), replaces the KV notes store with a Neon Postgres sales database reached via `pg`, applies numbered migrations cleanly on a fresh Neon branch from `staging.flat_sales` through 1NF, 2NF, and 3NF (`customers`, `categories`, `products`, `orders`, `order_items`) with `org_id` in every primary and foreign key plus `NOT NULL`/`CHECK`/`UNIQUE` constraints and deliberate `order_items.unit_price`, exposes three read-only fixed-SQL tools (`describe_schema`, `answer_business_question`, `compare_designs`) scoped strictly to the verified caller's company, passes `npm run typecheck` and real-Postgres + Worker Vitest suites without mocking SQL, records the 1NF–3NF walkthrough and Mermaid ER diagram in this file, and works end to end in Claude and ChatGPT.

## Brief (Panaversity AI Method)

- **Outcome:** A remote MCP server in `step-05-relational-databases/src/index.ts` and `step-05-relational-databases/src/server.ts` (copied and evolved from Step 04) with:
  - **Auth database (D1 only):** Better Auth OAuth 2.1 + D1 (`AUTH_DB`, `learn-mcp-step-05-auth`) for users, organizations, roles, and OAuth tokens, keeping `list_company_members` (admin-only) and removing the `NOTES` KV binding and notes tools.
  - **Business database (Neon Postgres):** Connected from the Worker with `node-postgres` (`pg`) using `DATABASE_URL` (Wrangler secret / `.dev.vars`), attaching an `error` listener to every `pg.Client` so dropped connections are logged cleanly.
  - **Numbered SQL migrations & runner:** SQL files in `db/migrations/` applied in order by an npm migration script (tracking applied versions), loading realistic flat sales data into `staging.flat_sales` and normalizing step by step through 1NF, 2NF, and 3NF into `customers`, `categories`, `products`, `orders`, and `order_items` (with `org_id` in every primary and foreign key, `NOT NULL`/`CHECK`/`UNIQUE` constraints, and `order_items.unit_price` kept on purpose), plus a seed script to copy demo company data into the learner's signed-in company.
  - **Three read-only MCP tools (fixed parameterized SQL only, never model-supplied SQL):**
    1. `describe_schema`: returns tables, columns, primary/foreign keys, and constraints.
    2. `answer_business_question`: accepts an enum of 10 named business questions (e.g., `monthly_revenue`, `top_products`, `best_customers`, etc.) and executes fixed parameterized SQL scoped to the caller's `org_id`.
    3. `compare_designs`: runs a named question against both `staging.flat_sales` and the normalized 3NF tables and reports the differences and anomalies.
  - **Automated tests** in `step-05-relational-databases/test/` running against a real Postgres test database owned by the test run (not a SQL mock) alongside Worker/MCP auth tests.
- **Context:** Stockroom's customers want to ask business questions about their sales ("who bought the most last month?"), and their history arrives as a messy spreadsheet with repeating groups and conflicting customer/product facts. This step teaches relational modeling (1NF, 2NF, 3NF) and safe read-only SQL tools on Neon Postgres while preserving D1 exclusively for auth. Authoritative rules: `AGENTS.md`, `step-05-relational-databases/README.md`, and the MCP `2026-07-28` specification.
- **Format:**
  - Worker and MCP server code in `step-05-relational-databases/src/index.ts` and `step-05-relational-databases/src/server.ts`
  - Numbered Postgres migrations in `step-05-relational-databases/db/migrations/` and migration/seed scripts in `step-05-relational-databases/scripts/` (plus D1 auth migration in `migrations/`)
  - Automated tests in `step-05-relational-databases/test/`
  - `.dev.vars.example` (never `.dev.vars`) and `wrangler.jsonc` configured for `learn-mcp-step-05`
  - 1NF/2NF/3NF walkthrough and Mermaid ER diagram appended to `step-05-relational-databases/NOTES.md`
- **Constraints:**
  - **Database roles (per `AGENTS.md` and `step-05-relational-databases/README.md`):** Cloudflare D1 is used **only for Better Auth data**; the relational sales schema lives in **Neon Postgres** accessed via `pg`. (Confirm before coding if you intended anything different.)
  - Do not edit bootcamp-owned files (`README.md`, `AGENTS.md`, `SUBMITTING.md`, `.claude/skills/`).
  - Never commit or push; never commit secrets, `.dev.vars`, or Neon connection strings.
  - Never accept arbitrary SQL or `org_id`/`user_id` inputs from the model; validate all tool inputs/outputs with Zod 4 wrapped in `z.object(...)` and resolve `orgId`/`userId`/`role` exclusively from the verified OAuth token + live D1 membership check.
  - Follow MCP SDK v2 (`@modelcontextprotocol/server`), `createMcpHandler` (`agents/mcp/server`), TypeScript strict mode (`noEmit`, `wrangler types && tsc`), and `compatibility_date` set to today's UTC date with no `nodejs_compat` flag.
  - Do not mock SQL in tests — run tests against a real Postgres database (a Neon test/dev branch or local Postgres).

## Pass-or-fail checks (Review Contract)

Every item below must pass before this step is ready to deploy and tag:

1. **Step isolation & configuration:**
   - Worker is named `learn-mcp-step-05` with its own D1 database (`learn-mcp-step-05-auth`), no `NOTES` KV binding, `compatibility_date` set to today's UTC date (no `nodejs_compat`), and no imports across step folders.
   - Only `.dev.vars.example` is tracked; no real secrets, `.dev.vars`, Neon connection strings, `node_modules/`, or `.wrangler/` files are staged or committed.
2. **Type-checking passes:**
   - `npm run typecheck` (`wrangler types && tsc`) exits with code `0` and zero errors.
3. **Numbered migrations run cleanly on a fresh Neon branch / Postgres database:**
   - The migration runner applies all numbered SQL files in `db/migrations/` in order, records applied versions, and is idempotent when re-run.
   - `staging.flat_sales` loads a year of realistic sales including repeating-group rows and data that demonstrates update, insert, and delete anomalies.
   - Normalized 3NF tables (`customers`, `categories`, `products`, `orders`, `order_items`) exist with `org_id` in every primary key and every foreign key, plus `NOT NULL`, `CHECK`, and `UNIQUE` constraints, and `order_items.unit_price` preserved as a deliberate copy on purpose.
   - Database constraints actively reject invalid data (e.g., negative quantities/prices, missing required fields, or a cross-tenant foreign key pointing at another company's row).
   - Seed script copies the demo company's data cleanly into a target signed-in `org_id`.
4. **Safe, read-only, fixed-SQL MCP tools work:**
   - `describe_schema`, `answer_business_question` (10 named questions enum), and `compare_designs` are registered with `readOnlyHint: true`, clear model-facing descriptions, Zod 4 `z.object(...)` input/output schemas, and return both structured content and a concise text summary.
   - None of the tools accept SQL, `org_id`, or `user_id` from tool arguments.
   - All 10 named business questions execute fixed parameterized SQL and return accurate numbers verified against the real database.
   - `compare_designs` executes against both `staging.flat_sales` and the normalized 3NF tables and surfaces real flat-table anomalies (e.g., conflicting customer cities, multi-product cells, catalog price drift).
   - Every `pg.Client` attaches an `error` event listener and is properly closed after use.
5. **Auth & tenant isolation hold:**
   - Better Auth OAuth 2.1 + D1 still protects `/mcp` (`401` with RFC 9728 `WWW-Authenticate` when unauthenticated, live D1 membership/role re-check on every request, `list_company_members` restricted to `admin`).
   - Company A's calls to `answer_business_question` and `compare_designs` never return or aggregate Company B's rows.
6. **Automated tests pass against a real Postgres database:**
   - `npm test` passes completely under Vitest's default timeout, running SQL assertions against a real Postgres test database (not a SQL mock).
7. **Documentation in `NOTES.md`:**
   - `NOTES.md` contains the 1NF, 2NF, and 3NF walkthrough (rule, violating columns, migration changes, anomalies, and why `unit_price` is kept on `order_items`) and a Mermaid ER diagram.
8. **Manual deployment & client verification (completed by learner after code approval):**
   - Migrations applied to a fresh `step-05` Neon branch, `DATABASE_URL` and `BETTER_AUTH_SECRET` set via `wrangler secret put`, deployed as `learn-mcp-step-05`, and `/mcp` URL recorded at the top of `NOTES.md`.
   - Tested in Claude and ChatGPT (schema explanation, three business questions, and flat-vs-normalized city anomaly); screenshots saved as `claude.png` and `chatgpt.png`.
   - Three-line Reflection completed in `NOTES.md`, diff reviewed in GitHub Desktop, committed by hand, tagged `step-05-done`, and pushed to your fork.

## Graded quality areas (target: 9.5 / 10; pass-or-fail checks always outrank grades)

- **Correctness:** Accurate 1NF → 2NF → 3NF schema, solid Postgres constraints, reliable migration runner, accurate fixed SQL for all 10 business questions and `compare_designs`, and real-Postgres test verification.
- **Security and tenant isolation:** D1 auth isolation, live membership/role enforcement, `org_id` in every primary/foreign key, parameterized fixed SQL only, no SQL injection or cross-tenant data leakage, and safe secret handling.
- **Clarity:** Readable, well-structured TypeScript in `src/index.ts` and `src/server.ts`, clean SQL migrations, and concise comments explaining *why*.

## 1NF, 2NF, and 3NF Walkthrough & ER Diagram

### Starting point: `staging.flat_sales` (`db/migrations/0001_staging_flat_sales.sql`)

Stockroom's customers send a year of sales history as one flat spreadsheet (`48` rows covering January–December 2025 for demo company `org_demo_stockroom`). Every row repeats the customer's details, product details, and category tax rate alongside the order line. That single table exhibits all three classic spreadsheet anomalies:

- **Update anomaly:**
  - *Customer city conflict:* Northwind Grocers (`CUST-001`) moved from **Seattle** to **Portland** in July 2025. Only rows from July onward were updated, so `staging.flat_sales` reports **two different cities** (`Seattle` and `Portland`) for `CUST-001`.
  - *Product rename & split:* `SKU-102` was renamed from `"Thermal Shipping Labels (500ct)"` to `"Thermal Shipping Labels (500-pack)"` in July 2025, splitting one SKU across two product names in flat reports.
- **Insert anomaly:** You cannot record a new category (`Cold Chain`) or a new catalog product (`SKU-501`, `Insulated Thermal Liner (20pk)`) without fabricating a fake order row.
- **Delete anomaly:** Harbor Books (`CUST-008`) appears only on one cancelled order (`ORD-2025-034`). Deleting cancelled orders from `staging.flat_sales` permanently erases Harbor Books's email (`hello@harborbooks.example`) and city (`Boston`).

---

### First Normal Form (1NF) — `db/migrations/0002_first_normal_form.sql`

- **Rule:** Every column holds a single atomic value (no comma-separated lists or repeating groups), and every row has a primary key.
- **Columns that broke 1NF in `staging.flat_sales`:** `product_sku`, `product_name`, and `category_name` on rows `7` (`ORD-2025-005`), `25` (`ORD-2025-018`), and `39` (`ORD-2025-029`), where two products were packed into comma-separated cells (with their prices summed into a single `unit_price`).
- **What migration `0002` does:** Creates `staging.sales_1nf` with primary key `(org_id, order_id, line_number)` and expands the three bundled rows into individual atomic order lines (producing `51` atomic lines from `48` flat rows).

---

### Second Normal Form (2NF) — `db/migrations/0003_second_normal_form.sql`

- **Rule:** The table is in 1NF, and every non-key column depends on the **whole** composite primary key, not just part of it (no partial dependencies).
- **Columns that broke 2NF in `staging.sales_1nf`:** The primary key is `(org_id, order_id, line_number)`, yet `order_date`, `order_status`, `customer_id`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_id)` — not on `line_number` — so they repeat on every line of a multi-item order.
- **What migration `0003` does:** Splits `staging.sales_1nf` into:
  - `staging.orders_2nf` keyed by `(org_id, order_id)`
  - `staging.order_lines_2nf` keyed by `(org_id, order_id, line_number)` with foreign key `(org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id)`.

---

### Third Normal Form (3NF) — `db/migrations/0004_third_normal_form.sql`

- **Rule:** The table is in 2NF, and no non-key column depends on another non-key column (no transitive dependencies). Each fact lives in one place.
- **Columns that broke 3NF in 2NF staging tables:**
  - In `staging.orders_2nf`: `customer_name`, `customer_email`, and `customer_city` depend on `customer_id`, not `order_id` → moved to `public.customers`.
  - In `staging.order_lines_2nf`: `product_name` and `category_name` depend on `product_sku`, not `(order_id, line_number)` → moved to `public.products`.
  - In `staging.order_lines_2nf`: `category_tax_rate` depends on `category_name`, not `product_sku` → moved to `public.categories`.
- **Multi-tenant composite keys & constraints:** Every table in `public` includes `org_id` in its `PRIMARY KEY` and in every `FOREIGN KEY` (for example `PRIMARY KEY (org_id, order_id)` and `FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)`), so Postgres itself rejects cross-tenant references. Tables also enforce `NOT NULL`, `UNIQUE` (`(org_id, email)`, `(org_id, name)`), and `CHECK` constraints (positive quantities/prices, valid statuses, tax rates between `0` and `1`).
- **Deliberate copy on purpose (`order_items.unit_price`):** We intentionally keep `unit_price` on `public.order_items` even though `public.products` has `catalog_price`. When `SKU-102` rose from `$18.00` to `$21.00` in July 2025, keeping `unit_price` on each order line preserves the exact historical price charged on earlier invoices instead of silently rewriting past revenue.
- **Insert & delete anomalies solved:** `public.categories` (`CAT-COLD`, `Cold Chain`) and `public.products` (`SKU-501`, `Insulated Thermal Liner (20pk)`) exist with zero orders, and `public.customers` retains `CUST-008` (`Harbor Books`) even without completed orders.

### Entity-Relationship Diagram (3NF Production Schema)

```mermaid
erDiagram
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
        timestamptz created_at
    }

    categories {
        text org_id PK
        text category_id PK
        text name UK
        numeric tax_rate
    }

    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text name UK
        numeric catalog_price
    }

    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
    }

    order_items {
        text org_id PK,FK
        text order_id PK,FK
        integer line_number PK
        text product_id FK
        integer quantity
        numeric unit_price
    }

    customers ||--o{ orders : "places (org_id, customer_id)"
    categories ||--o{ products : "groups (org_id, category_id)"
    orders ||--|{ order_items : "contains (org_id, order_id)"
    products ||--o{ order_items : "sold_as (org_id, product_id)"
```

## Client test log

Verified end-to-end against `https://learn-mcp-step-05.smartydaniazhar234.workers.dev/mcp` (company `Personal's Company`, `org_id`: `ff3418ef-9891-4466-9d62-e4c9456eaec7`) in both **Claude** and **ChatGPT** (custom MCP server):

- **OAuth & tenant seeding:** Signed up through Better Auth on D1 (`learn-mcp-step-05-auth`), retrieved the company's `org_id`, and seeded Neon (`npm run db:seed -- ff3418ef-9891-4466-9d62-e4c9456eaec7`: 8 customers, 5 categories, 9 products, 35 orders, 51 order items, and 48 `staging.flat_sales` rows).
- **Schema explanation (`describe_schema`):** Both Claude and ChatGPT accurately explained the 3NF production tables (`customers`, `categories`, `products`, `orders`, `order_items`), their composite `(org_id, ...)` primary/foreign keys, and constraints.
- **Total 2025 revenue (`answer_business_question` → `monthly_revenue`):** **$19,545.50** across completed and shipped orders.
- **Top 3 customers (`answer_business_question` → `best_customers`):**
  1. **Northwind Grocers** (`CUST-001`, Portland) — 7 orders, **$4,905.00**
  2. **Summit Electronics** (`CUST-006`, Denver) — 5 orders, **$4,263.00**
  3. **Metro Coffee Roasters** (`CUST-003`, Austin) — 5 orders, **$2,944.00**
- **Historical price change (`answer_business_question` → `price_change_impact` / `compare_designs`):** **`SKU-102` (`Thermal Shipping Labels (500-pack)`)** increased from **$18.00** to **$21.00** in July 2025 across 159 completed/shipped units. Keeping `order_items.unit_price` as a deliberate copy on purpose preserves actual historical revenue at **$3,204.00**, preventing **$135.00** of overstatement (**$3,339.00**) if recomputed from current `products.catalog_price`.
- **Flat vs. normalized anomaly (`compare_designs`):** Confirmed why `staging.flat_sales` reported two conflicting cities (`Seattle` and `Portland`) for Northwind Grocers (`CUST-001`) while `public.customers` holds one authoritative city (`Portland`).

## Reflection

- **What I learned:** Moving business data into Neon Postgres (separate from D1 auth) and normalizing a messy flat spreadsheet step by step through 1NF, 2NF, and 3NF with composite `(org_id, ...)` keys eliminates update, insert, and delete anomalies—while keeping `order_items.unit_price` on purpose preserves historical invoice accuracy behind fixed, parameterized MCP tools.
- **What was hard and how I got past it:** Coordinating OAuth sign-up on remote D1 with seeding the live Neon dataset took careful troubleshooting when transient Wrangler network timeouts delayed looking up my company's `org_id`. Verifying connectivity, querying the remote `organization` table for `org_id`, running `npm run db:seed`, and cross-checking the same revenue, customer, and price-change figures in both Claude and ChatGPT confirmed everything worked end to end.
- **What I will learn next on my own:** Next I will explore Step 06's production Postgres patterns—Cloudflare Hyperdrive connection pooling, safe transactional write tools, pagination, and Postgres Row-Level Security—so tenant boundaries are enforced inside the database engine as well as in query predicates.

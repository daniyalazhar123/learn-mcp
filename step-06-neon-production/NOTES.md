# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

#### Live Planted-Bug Verification Log (step-06-dev Neon branch)

- **Live `/mcp` URL:** https://learn-mcp-step-06.smartydaniazhar234.workers.dev/mcp

116 lines hidden
Because current_setting('app.tenant_id', true) returns NULL when unset, any query outside forTenant(ctx, fn) fails closed (reads 0 rows, rejects writes with SQLSTATE 42501). Using is_local = true in set_config('app.tenant_id', $1, true) guarantees Postgres clears app.tenant_id automatically on COMMIT/ROLLBACK before Hyperdrive reuses the pooled connection.

Planted Bugs: Which Check Catches Which Bug (Book Lesson 19.12)
Planted bug
What breaks
Caught by Data Matrix?
Caught by Query-Level Check?
Why
1. Policy with WITH CHECK (true)

Company A can INSERT rows with org_id = Company B even though USING still hides Bob's rows on SELECT

Yes (cross-tenant INSERT matrix expects 42501 and fails when insert succeeds)

No (SQL text is unchanged)
RLS WITH CHECK governs new/updated rows; testing cross-tenant writes on every table catches weak WITH CHECK clauses immediately.

2. Query run outside forTenant (no app.tenant_id)

Tool/query executes without calling set_config('app.tenant_id', \$1, true)

Yes (fail-closed matrix returns 0 rows / rejects writes; static boundary test also checks only forTenant creates pg.Client)

Static boundary test catches new Client outside forTenant

Under forced RLS, failing to call forTenant fails closed instead of leaking, and the static boundary check prevents bypassing forTenant.

3. Tool query missing WHERE org_id = \$1

Application query omits explicit tenant predicate, relying solely on RLS
No (forced RLS hides Company B's rows, so the data matrix still sees zero leakage!)

Yes (both findQueriesMissingOrgIdWhereFilter static audit and live BYPASSRLS query execution catch it immediately)

Defense-in-depth requires both the app query AND RLS to enforce org_id. Only checking the queries themselves (statically and/or under a BYPASSRLS role on a test database) catches a missing WHERE org_id filter before an RLS mistake turns it into a real breach.

Live Planted-Bug Verification Log (step-06-dev Neon branch)
All three bugs were planted one at a time against the live step-06-dev Neon branch, verified with Vitest, and then removed:

Planted Bug #1 (ALTER POLICY tenant_isolation ON public.customers WITH CHECK (true)):
Result: Caught by the Data Matrix test (Cross-tenant INSERT into public.customers must fail with RLS 42501: expected undefined to be '42501'), proving Alice's write with Bob's org_id slipped through until WITH CHECK (org_id = current_setting('app.tenant_id', true)) was restored.
Planted Bug #2 (Query outside forTenant in list_orders — direct new Client without set_config):
Result: Caught by both the static boundary test and the live tool/Data Matrix tests (expected [ 'new Client(', 'new Client(' ] to have a length of 1 but got 2; list_orders failed closed returning 0 rows for both Alice and Bob). Restored forTenant(caller, ...).
Planted Bug #3 (Removed o.org_id = $1 from LIST_ORDERS_SQL):
Result:
data matrix: every MCP tool isolates Alice and Bob completely PASSED — proving the Data Matrix alone cannot catch a missing WHERE org_id filter because forced RLS hides Bob's rows.
Both query-level checks FAILED and caught it immediately:
Static query audit: expected [ 'list_orders' ] to deeply equal []
Live BYPASSRLS query execution: Query list_orders leaked Bob's data without RLS (returned ORD-BETA-1 / Beta Exclusive Corp).
Restored WHERE o.org_id = $1 in LIST_ORDERS_SQL.
Hyperdrive Local Note
Miniflare's local Hyperdrive binding decodes password from CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE and builds HYPERDRIVE.connectionString without re-encoding reserved characters like @. Passing Hyperdrive's structured fields (host, port, user, password, database) directly to new Client(...) in src/server.ts avoids URL re-parsing and works cleanly with any password in both local Miniflare and production Cloudflare Hyperdrive.

Client test log
Verified end-to-end against https://learn-mcp-step-06.smartydaniazhar234.workers.dev/mcp in both Claude and ChatGPT (same company, Personal's Company, returning identical numbers across both clients):

Recent orders (list_orders): 10 most recent orders, from ORD-2025-035 (Northwind Grocers, $1,260.00) through ORD-2025-026.
Monthly sales summary (get_sales_summary): 32 completed/shipped orders, 495 units sold, $19,545.50 total revenue.
Best month: December 2025 — $2,793.00 (77 units).
Lowest months: February and June 2025 — $1,036.00 each.
Schema (describe_schema): categories (5), customers (8), products (9), orders (35), order_items (51).
Paging (list_orders): Orders 11-20 listed correctly in both clients (ORD-2025-025 to ORD-2025-016).
Create order (create_order): Test order for Northwind Grocers, SKU-102 x 1 = $21.00, Status Pending, in both clients.
Screenshots: images/claude_1.png, images/claude_2.png, images/claude_3.png, images/chatgpt_1.png, images/chatgpt_2.png, images/chatgpt_3.png, images/claude_4.png, images/chatgpt_4.png.
Reflection
What I learned: The JWKS error showed that changing BETTER_AUTH_SECRET breaks decryption of the old key — the jwks table must be cleared. Getting identical numbers from both Claude and ChatGPT is the real proof that production + RLS works correctly.
What was hard and how I got past it: The new company showed empty data because the seed was on the old org — seeding had to be run for the new org_id.
What I will learn next on my own: I want to explore on my own how shared vs dedicated tenant databases affect isolation, cost, and scaling in Step 07.
# Step 07: Multi-Tenant MCP Servers and Databases

-  **Live `/mcp` URL:** https://learn-mcp-step-07.smartydaniazhar234.workers.dev/mcp*
- 

## Done when

Done when `learn-mcp-step-07` serves multiple companies from one Worker using one `TenantContext` (`{ orgId, userId, role, tier }`) resolved exclusively from the verified Better Auth OAuth token with live D1 membership and role re-checks on every request, routes shared-tier companies to the shared Neon database via Hyperdrive with forced per-transaction Row-Level Security (`set_config('app.tenant_id', $1, true)`) and enterprise-tier companies to a dedicated Neon database via its own Hyperdrive binding behind one tier-agnostic `forTenant` layer, provides tenant-scoped helpers (`tenantKey`, `tenantObjectName`, `TenantEnvelope`), exposes company management and sales tools (`list_my_companies`, `get_company_settings`, admin-only `update_company_settings`, `invite_member`, `remove_member`, plus Step 05/06 sales tools, resources, and prompts) with zero `org_id`/`user_id` tool arguments, documents the isolation-model comparison, decision, and test results in `TENANCY.md`, passes `npm run typecheck` and the full `test/tenancy/` cross-tenant isolation suite (`npm test`), and works end to end for two companies in Claude and ChatGPT.

## Brief (Panaversity AI Method)

- **Outcome:** A self-contained, multi-tenant remote MCP server in `step-07-multi-tenancy/src/index.ts` and `step-07-multi-tenancy/src/server.ts` (adapted from `step-05-relational-databases/` since `step-06-neon-production/` has no code yet, incorporating Step 06's Hyperdrive + forced RLS + production sales tools foundation alongside all Step 07 requirements):
  - **Tenancy decision record (`TENANCY.md`):** Compares shared schema + RLS (pool), schema per tenant (bridge), and database / Neon project per tenant (silo) on isolation, cost, migrations, noisy neighbours, backups, and compliance; recommends shared schema + RLS for standard companies and a dedicated Neon database for enterprise companies; maps every place the server touches company data (tools, resources, prompts, KV, logs); documents the invitation acceptance constraint (no outbound email; verified-email match on a signed-in server page); and records cross-tenant test results.
  - **One tenant context per request & helpers:**
    - Resolves `{ orgId, userId, role, tier }` once per request strictly from the verified OAuth token (company selected when connecting; one company per token lifetime) and re-checks live membership and current role against D1 (`AUTH_DB`) on every request so removed members and demoted admins lose access immediately on the next call.
    - Passes `TenantContext` to every tool, resource, and prompt handler; no tool, resource, or prompt accepts `org_id` or `user_id` as input.
    - Exports and unit-tests `tenantKey(ctx, ...parts)` for KV (`org:<orgId>:...`), `tenantObjectName(ctx, scope?)` for Durable Objects (`org:<orgId>:user:<userId>` or `org:<orgId>`), and `TenantEnvelope` (`{ orgId, userId, requestId }`) for future Queues, Workflows, Tasks, and Events.
  - **Tenant router & multi-database migrations:**
    - Tracks each company's isolation tier (`shared` | `enterprise`) and database binding name in a `tenants` registry table (`org_id`, `tier`, `database_binding`).
    - Routes `shared` companies through the shared Hyperdrive binding (query caching off) with `forTenant(ctx, fn)` setting `set_config('app.tenant_id', $1, true)` inside each transaction, and routes `enterprise` companies through their own dedicated Hyperdrive binding (query caching off) pointing at a dedicated Neon database (also running under `forTenant` + forced RLS for defense-in-depth).
    - No tool handler knows which tier or database binding it is using.
    - Numbered SQL migrations in `db/migrations/` (3NF sales tables + `company_settings`, least-privilege `NOBYPASSRLS` connector role, `ENABLE` + `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`), plus an npm script (`db:migrate`) that applies the exact same numbered migrations across every configured tenant database (shared and dedicated).
  - **Sales & company MCP tools, resources, and prompts:**
    - Production sales tools scoped via `TenantContext` + `forTenant`: `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders` (filters + cursor pagination), `get_sales_summary` (totals by month, product, or customer), and `create_order` (strict Zod 4 validation, transactional insert of order + `order_items` copying `products.catalog_price` into `unit_price`).
    - Company tools: `list_my_companies` (lists caller's companies and instructs reconnecting to switch — no switch-company tool), `get_company_settings` (cached in Workers KV under `tenantKey(ctx, "settings")` backed by Neon with RLS), admin-only `update_company_settings` (`currency`, `fiscalYearStartMonth`, `salesThreshold`, clearing/refreshing KV cache on update), admin-only `invite_member` (writes invitation via Better Auth's D1 adapter inside tenant context and returns a signed-in acceptance URL `/invitations/accept?id=...` that verifies matching verified email), and admin-only `remove_member` (removes member from caller's company only, taking effect on the removed member's very next call).
    - Tenant-scoped MCP resource(s) (e.g., order detail and company settings resources) and prompt(s), all scoped via `TenantContext` and returning identical "not found" responses for missing vs. other-company IDs.
  - **Automated test suite (`test/` and `test/tenancy/`):**
    - Unit tests for `tenantKey`, `tenantObjectName`, `TenantEnvelope`, and schema guards.
    - Cross-tenant isolation suite in `test/tenancy/` running via `npm test` with a shared-tier company and a dedicated-tier company (plus a second shared-tier company to prove shared-table RLS).
- **Context:** Stockroom is onboarding many small distributors on a shared plan and one large retailer that requires its own database and sign-in, all served from one deployment where a single cross-tenant leak would end the business. Authoritative sources: `AGENTS.md`, `step-07-multi-tenancy/README.md`, `step-06-neon-production/README.md` (for RLS/Hyperdrive rules), and the MCP `2026-07-28` specification.
- **Format:**
  - All runtime Worker, auth, tenant context, tenant router, KV cache, and MCP server code in `step-07-multi-tenancy/src/index.ts` and `step-07-multi-tenancy/src/server.ts`
  - Tenancy architecture decision record and test log in `step-07-multi-tenancy/TENANCY.md`
  - D1 auth + tenant registry migrations in `step-07-multi-tenancy/migrations/`, Postgres migrations in `step-07-multi-tenancy/db/migrations/`, and multi-DB migration/seed scripts in `step-07-multi-tenancy/scripts/`
  - Automated tests in `step-07-multi-tenancy/test/` and `step-07-multi-tenancy/test/tenancy/`
  - Step config files (`package.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, `.dev.vars.example`)
- **Constraints:**
  - **No code before approval:** Write no source, config, migration, or test files until you approve this brief.
  - **No Git or deploy actions:** Never commit, tag, push, or deploy (`wrangler deploy`).
  - **Bootcamp stack & rules (`AGENTS.md`):** TypeScript strict mode (`noEmit`, `wrangler types && tsc`), MCP SDK v2 (`@modelcontextprotocol/server`), Cloudflare `createMcpHandler` (`agents/mcp/server`, never `McpAgent`), Zod 4 with `z.object(...)` on all tool inputs/outputs, `compatibility_date` set to today's UTC date (no `nodejs_compat` flag), D1 for auth/tenant registry only, Workers KV for per-company settings cache, Neon Postgres via Hyperdrive (query caching off) for business data, and no imports across step folders.
  - **No secrets in repo:** `.dev.vars.example` only; never commit `.dev.vars`, tokens, or Neon connection strings.
  - **Do not edit bootcamp-owned files:** Leave `README.md`, `AGENTS.md`, `SUBMITTING.md`, and `.claude/skills/` untouched.
  - **Open item to confirm before coding:**
    1. Because `step-06-neon-production/` currently contains only `README.md`, we will scaffold Step 07 from `step-05-relational-databases/` and include Step 06's Hyperdrive, forced RLS, and production sales tools (`list_orders`, `get_sales_summary`, `create_order`) directly in Step 07.
    2. Prompt 6 of `README.md` (per-company OIDC SSO via Better Auth's SSO plugin) is marked **Optional** — please confirm whether you want it included now or skipped for this pass.

## Pass-or-fail checks (Review Contract)

Every check below must pass before this step is ready to deploy and tag (`a failed test or security check always outweighs any grade`):

1. **Step isolation & clean configuration:**
   - Worker is named `learn-mcp-step-07` with its own D1 database (`learn-mcp-step-07-auth`), its own KV namespace for settings cache, dedicated Hyperdrive bindings (`HYPERDRIVE_SHARED` and enterprise binding, both with query caching disabled), `compatibility_date` set to today's UTC date (no `nodejs_compat`), and zero imports across step folders.
   - Only `.dev.vars.example` is tracked; no secrets, `.dev.vars`, Neon connection strings, `node_modules/`, or `.wrangler/` files are included.
2. **Type-checking passes:**
   - `npm run typecheck` (`wrangler types && tsc`) exits with code `0` and zero TypeScript errors.
3. **Tenancy decision record (`TENANCY.md`) is complete:**
   - Compares shared schema + RLS, schema per tenant, and database/project per tenant across isolation, cost, migrations, noisy neighbours, backups, and compliance.
   - Records the chosen architecture (shared + RLS default; dedicated Neon DB for enterprise), lists every place company data is touched, documents the no-email invitation acceptance rule, and records the cross-tenant test results.
4. **Tenant context & live authorization hold on every request:**
   - `TenantContext` (`{ orgId, userId, role, tier }`) is resolved once per request solely from the verified OAuth token + live D1 membership/role lookup.
   - Negative test: a removed member's previously valid OAuth token is rejected immediately on the next call.
   - Negative test: a demoted admin calling `update_company_settings`, `invite_member`, or `remove_member` receives a clear 403-style error immediately on the next call.
   - Negative test: attempting to connect/act on a company the user does not belong to is refused.
   - Schema guard test: zero tools, resources, or prompts accept `org_id` or `user_id` as input, and passing an extra company ID argument is rejected.
5. **Tenant-scoped helpers pass unit tests:**
   - `tenantKey(ctx, ...parts)` prefixes every key with `org:<orgId>:...` and rejects invalid/empty segments.
   - `tenantObjectName(ctx, scope?)` produces deterministic `org:<orgId>:user:<userId>` (and company-scoped `org:<orgId>`) names.
   - `TenantEnvelope` (`{ orgId, userId, requestId }`) helper constructs and validates tenant envelopes cleanly.
6. **Tenant router & forced RLS hold across shared and dedicated tiers:**
   - Shared-tier companies route through the shared Hyperdrive config with per-transaction `set_config('app.tenant_id', $1, true)` via `forTenant(ctx, fn)`.
   - Enterprise-tier companies route through their own dedicated Hyperdrive config to a dedicated database, with the exact same numbered migrations applied to both via the migration script.
   - No tool handler checks `ctx.tier` or imports database-routing internals.
   - Postgres RLS is enabled and forced (`ENABLE` + `FORCE ROW LEVEL SECURITY`) with `USING` and `WITH CHECK` on every business table (including `company_settings`), the connector role has `rolbypassrls = false`, and a query with no tenant set fails closed (returns zero rows).
7. **Company & sales MCP tools, resources, and prompts work:**
   - `list_my_companies`, `get_company_settings`, `update_company_settings` (admin-only, KV cache cleared on update), `invite_member` (admin-only + signed-in verified-email acceptance route), `remove_member` (admin-only), plus sales tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`) all validate with Zod 4 `z.object(...)`, set accurate tool annotations, and return structured content + concise text.
8. **Cross-tenant test suite (`test/tenancy/`) passes completely via `npm test`:**
   - Tests run with a shared-tier company and a dedicated-tier company (plus a second shared-tier company) and prove every cross-company attempt fails:
     - Guessed order/customer/product IDs return identical "not found" (no existence leak).
     - Cross-company resource URIs and prompt invocations are blocked / return "not found".
     - KV settings cache keys for Company A cannot read or overwrite Company B's settings.
     - Planted-bug test: a query with its `WHERE org_id = ...` clause removed still returns zero rows from another company because RLS enforces isolation.
     - Switching to a company the user does not belong to fails.
     - Removed member access and demoted admin tool calls fail immediately.
9. **Manual deployment, client testing & submission (completed by learner after code approval):**
   - Step 07 Neon branch + dedicated enterprise Neon database provisioned, migrations run across both, Hyperdrive configs created with query caching off, D1 auth DB + KV namespace created, secrets set via `wrangler secret put`, deployed as `learn-mcp-step-07`, and live `/mcp` URL recorded at the top of `NOTES.md`.
   - Verified in Claude and ChatGPT with two users in different companies (including a two-company user picking each company in turn, member vs. admin settings update, and cross-company order ID refusal); screenshots saved as `claude.png` and `chatgpt.png`.
   - Three-line Reflection added to `NOTES.md`, diff reviewed in GitHub Desktop, committed by hand, tagged `step-07-done`, and pushed to your fork.

## Graded quality areas (target: 9.5 / 10; pass-or-fail checks always outrank grades)

- **Correctness:** Accurate tenant context resolution, tier-agnostic routing, transactional `create_order`, cursor pagination, KV cache invalidation, and verified cross-tenant tests.
- **Security and tenant isolation:** Zero cross-tenant leaks across shared and dedicated tiers, forced RLS + `NOBYPASSRLS`, live membership/role enforcement, identical "not found" errors, no `org_id`/`user_id` inputs, and safe secret handling.
- **Clarity:** Clean, readable TypeScript in `src/index.ts` and `src/server.ts`, clear `TENANCY.md` decision record, and concise comments explaining *why*.

# Step 07 — Multi-Tenancy

## Goal
Route each company (tenant) to its own database tier with RLS isolation.
Shared tenants use HYPERDRIVE_SHARED, enterprise tenants use HYPERDRIVE_ENTERPRISE.
Worker never uses owner credentials. All data access goes through stockroom_connector (NOBYPASSRLS).

## Live URL
https://learn-mcp-step-07.smartydaniazhar234.workers.dev
MCP: https://learn-mcp-step-07.smartydaniazhar234.workers.dev/mcp

## Infra
- D1 learn-mcp-step-07-auth: Better Auth + tenants table (org_id, tier, database_binding)
- KV SETTINGS_KV: company settings cache
- Neon branches: step-07-shared (parent step-06), step-07-enterprise (parent step-06)
- Hyperdrive learn-mcp-step-07-shared: stockroom_connector, caching disabled
- Hyperdrive learn-mcp-step-07-enterprise: stockroom_connector, caching disabled
- Role stockroom_connector: LOGIN, NOBYPASSRLS, least-privilege GRANTs only
- BETTER_AUTH_SECRET: 32-char, in wrangler secret + .dev.vars (git-ignored)

## Tests
- npm test: 24 passed, 1 skipped

## Verification (Claude + ChatGPT, 2026-12-15)
Two separate Gmail accounts, two separate orgs, both tier=shared:
- Org bf25726a-d989-48fd-a117-d78fe7637360 (smartydaniazhar234@gmail.com)
- Org ed184c25-abf5-4b97-9ff3-364899afbf94 (daniazhar12345@gmail.com)

Seed per org on shared:
- customers: 8, categories: 5, products: 9, orders: 35, order_items: 51, staging_flat_sales: 96 per org

Claude result: Customers 8, Orders 35, Products 9, Categories 5, Order items 51
ChatGPT result: Customers 8, Orders 35, Products 9, Categories 5, Order items 51

Isolation: each org saw only its own 8 customers. No cross-tenant leak.

## Fixes during setup
- wrangler.jsonc: removed duplicate D1/KV entries, kept single AUTH_DB + SETTINGS_KV
- .dev.vars: removed extra words after CONNECTOR_ROLE_PASSWORD (was 97 chars, fixed to 23)
- SHARED_OWNER_DATABASE_URL was pointing to enterprise host, fixed to shared host ep-green-bar
- Created stockroom_connector role on shared (was missing), set password from .dev.vars, applied GRANTs
- Created company_settings table on shared (was missing), seeded org_demo_stockroom
- Hyperdrive update failed with Invalid credentials until Neon password matched .dev.vars

## Reflection
Biggest lesson: org identity comes from Better Auth login, not from a manually passed org_id.
Claude/ChatGPT display name "Personal's Company" is the default for every new org — same name does not mean same company. org_id is the real separator.
Second lesson: owner URLs and connector URLs must never be mixed. Owner is only for migrate/seed. Hyperdrive must always use stockroom_connector, otherwise RLS is bypassed.
Third lesson: .dev.vars must be kept clean — one extra word after a password breaks the whole Hyperdrive chain.

## Security note
Connection strings / passwords were pasted in chat during debugging. Exposed connector password must be reset after deploy and Hyperdrive/.dev.vars updated accordingly. Never paste secrets in chat.
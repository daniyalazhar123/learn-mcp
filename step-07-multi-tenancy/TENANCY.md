# Tenancy Architecture Decision Record (`learn-mcp-step-07`)

## Context: Stockroom's Multi-Tenant Requirement

Stockroom serves two distinct segments from a single Cloudflare Workers deployment (`learn-mcp-step-07`):

1. **Many small distributors** on a standard plan who need low per-tenant cost, instant onboarding, and strict row-level isolation.
2. **Enterprise retailers** who contractually require their own dedicated database (physical isolation, independent point-in-time backups, and noisy-neighbour protection).

A single cross-tenant data leak between any two companies would end Stockroom's business. At the same time, running a separate Worker deployment per customer does not scale operationally.

---

## Comparison of Isolation Models

| Dimension | Shared Schema + Forced RLS *(Pool)* | Schema per Tenant *(Bridge)* | Database / Neon Project per Tenant *(Silo)* |
| --- | --- | --- | --- |
| **Data isolation** | Logical isolation enforced by PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` + `WITH CHECK` on `current_setting('app.tenant_id', true)`), composite `(org_id, ...)` primary/foreign keys, and a `NOBYPASSRLS` connector role. | Namespace isolation per PostgreSQL schema (`tenant_a.orders`, `tenant_b.orders`). Still shares one database catalog, shared buffers, and compute; misconfigured `search_path` can cross tenants. | Strongest isolation: separate PostgreSQL database (or separate Neon project with dedicated compute and storage). Physical separation of tables, indexes, and connection pools. |
| **Cost** | Lowest. Hundreds or thousands of companies share one Neon database and one Hyperdrive binding. | Moderate. One database, but PostgreSQL catalog bloat grows linearly with thousands of schemas and degrades planner/catalog performance. | Highest. Each enterprise tenant requires its own Neon database/project and Hyperdrive configuration. |
| **Migrations** | Simplest: run each numbered migration once against the shared database. | Complex: every migration must loop over every tenant schema, and partial failures leave schemas out of sync. | Moderate at enterprise scale: the exact same numbered migrations run across the shared database and each dedicated enterprise database (`npm run db:migrate`). Manageable when only enterprise tenants use silos. |
| **Noisy neighbours** | Shared CPU, I/O, and connection pool; requires query limits, pagination, and per-company rate limits (added in later steps). | Shares the same database compute and I/O pool, so heavy queries in one schema still slow other tenants. | Eliminated at the database/project level: an enterprise tenant's heavy reporting workload never contends with shared-tier tenants (especially with a dedicated Neon project). |
| **Backups & restore** | Point-in-time recovery (PITR) restores the entire shared database; restoring a single company requires extracting rows from a branched restore. | Same shared WAL/PITR; single-schema restore still requires selective `pg_dump`/branch extraction. | Clean per-tenant PITR and Neon branching: an enterprise tenant can be backed up, restored, exported, or offboarded (deleted) independently. |
| **Compliance & enterprise procurement** | Meets standard SaaS security requirements when paired with forced RLS, composite tenant FKs, and automated cross-tenant tests. | Rarely satisfies strict enterprise "separate database" clauses while still adding operational complexity. | Directly satisfies contractual "dedicated database" and data-residency requirements (especially when placed in a tenant-specific Neon project/region). |

---

## Decision: Hybrid Pool + Silo Behind One Tier-Agnostic Router

We choose **Shared Schema + Forced RLS (Pool)** as the default for all standard companies and **Dedicated Neon Database (Silo)** for the `enterprise` tier, rejecting Schema-per-Tenant (Bridge) because it combines high migration/catalog complexity without delivering physical or compute isolation.

### How the Hybrid Architecture Works

1. **One `TenantContext` per request (`src/index.ts` → `src/server.ts`):**
   - Every `/mcp` request verifies the Better Auth OAuth 2.1 access token (`requireMcpAuth`).
   - `orgId` is read **only** from the verified token's `org_id` claim (chosen by the user at OAuth connect time; a token speaks for one company for its entire lifetime).
   - On **every request**, the Worker runs a single live D1 (`AUTH_DB`) lookup joining `"member"`, `"organization"`, `"user"`, and `"tenants"` to resolve:
     `{ orgId, orgName, userId, email, userName, role, tier, databaseBinding, requestId }`.
   - If the user has been removed from the company, `/mcp` immediately returns `403 Forbidden` (closing the token-expiry window from book lesson 18.14). If an admin has been demoted to `member`, the live `role` immediately blocks admin tools on the very next call.
2. **Tier-agnostic Tenant Router (`forTenant(ctx, fn)` in `src/server.ts`):**
   - The D1 `"tenants"` registry table stores `(org_id, tier, database_binding)`.
   - `shared` tenants route to `HYPERDRIVE_SHARED`; `enterprise` tenants route to their dedicated Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`). An enterprise tenant never silently falls back to `HYPERDRIVE_SHARED`.
   - Both Hyperdrive bindings MUST be created with **`--caching-disabled=true`** because Hyperdrive query caching does not inspect PostgreSQL session variables (`app.tenant_id`).
   - Inside `forTenant(ctx, fn)`, the router opens a transaction (`BEGIN`), calls `SELECT set_config('app.tenant_id', $1, true)` (transaction-local so pooled connections never leak tenant state across requests), runs `fn(client)`, and commits (`COMMIT`) or rolls back (`ROLLBACK`).
   - **No tool, resource, or prompt handler inspects `ctx.tier` or `ctx.databaseBinding`.** Every handler simply calls `forTenant(ctx, ...)`.
   - Dedicated enterprise databases run the **exact same numbered migrations** (`0001`–`0005`) including forced RLS, providing defense-in-depth even inside a siloed database.
3. **Tenant-scoped Helpers for All Non-SQL State (`src/server.ts`):**
   - `tenantKey(ctx, ...parts)` → `org:<orgId>:<part1>:...` for Workers KV (and future caches).
   - `tenantObjectName(ctx, scope?)` → `org:<orgId>:user:<userId>` (or `org:<orgId>` for company-wide Durable Objects in Step 11+).
   - `TenantEnvelope` (`{ orgId, userId, requestId }`) for Queues, Workflows, Tasks, and Events in Steps 12–15+.
4. **Closing RLS Gaps (Book Lesson 19.10):**
   - Every business and staging table has both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with explicit `USING` and `WITH CHECK` policies on `org_id = current_setting('app.tenant_id', true)`.
   - When `app.tenant_id` is unset, `current_setting(..., true)` returns `NULL`, so queries **fail closed** (zero rows visible, writes rejected).
   - The Worker connects as `stockroom_connector`, created in migration `0005` with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS` (never via the Neon console, which adds `neon_superuser`/`BYPASSRLS`).
   - `TRUNCATE` and schema `CREATE` privileges are revoked from `PUBLIC` and `stockroom_connector`; no `SECURITY DEFINER` functions or non-invoker views are exposed.
   - Missing vs. cross-company lookups return **identical** `"Order not found."` / `"Member not found in this company."` messages so callers cannot probe whether an ID exists in another company.
   - Structured logs record `{ requestId, orgId, userId, tier, method }` only — never business row contents, connection strings, or tokens.

---

## Inventory of Company Data Touchpoints

| Surface | Name / Path | Store | How Tenant Context Is Enforced |
| --- | --- | --- | --- |
| **Tool** | `describe_schema` | Neon via `forTenant` | Transaction-scoped `app.tenant_id` + `WHERE org_id = $1` for row counts. No `org_id`/`user_id` input. |
| **Tool** | `answer_business_question` | Neon via `forTenant` | Fixed parameterized SQL only, scoped by `forTenant` + `WHERE org_id = $1`. |
| **Tool** | `compare_designs` | Neon via `forTenant` | Compares `staging.flat_sales` and 3NF `public.*` tables inside `forTenant` + `WHERE org_id = $1`. |
| **Tool** | `list_orders` | Neon via `forTenant` | Filtered keyset-paginated query inside `forTenant` + `WHERE o.org_id = $1`. |
| **Tool** | `get_order` | Neon via `forTenant` | Single order lookup inside `forTenant` + `WHERE org_id = $1 AND order_id = $2`; identical `"Order not found."` error. |
| **Tool** | `get_sales_summary` | Neon via `forTenant` | Aggregated by month/product/customer inside `forTenant` + `WHERE o.org_id = $1`. |
| **Tool** | `create_order` | Neon via `forTenant` | Single transaction inside `forTenant`: validates customer & products belong to `ctx.orgId`, inserts `orders` + `order_items` with `org_id = ctx.orgId`. |
| **Tool** | `list_my_companies` | D1 (`AUTH_DB`) | Queries `"member"` filtered by verified `ctx.userId`; instructs reconnecting via OAuth to switch companies (never mutates active company). |
| **Tool** | `list_company_members` | D1 (`AUTH_DB`) | Admin-only (`isCompanyAdmin(ctx.role)`); queries `"member"` strictly where `"organizationId" = ctx.orgId`. |
| **Tool** | `get_company_settings` | Workers KV + Neon via `forTenant` | Reads `SETTINGS_KV` at `tenantKey(ctx, "settings")` (`org:<orgId>:settings`); falls back to `public.company_settings` inside `forTenant`. |
| **Tool** | `update_company_settings` | Neon via `forTenant` + Workers KV | Admin-only; upserts `public.company_settings` inside `forTenant` and deletes `tenantKey(ctx, "settings")` from `SETTINGS_KV`. |
| **Tool** | `invite_member` | D1 (`AUTH_DB`) | Admin-only; inserts `"invitation"` row for `ctx.orgId` through Better Auth's D1 schema/adapter and returns signed-in acceptance URL. |
| **Tool** | `remove_member` | D1 (`AUTH_DB`) | Admin-only; accepts `memberEmail` (no `user_id`/`org_id` input), deletes from `"member"` strictly within `ctx.orgId`, prevents removing last admin. |
| **Resource** | `stockroom://company/settings` | Workers KV + Neon via `forTenant` | Scoped to `ctx.orgId` with private cache scope (`cacheScope: "private"`). |
| **Resource** | `stockroom://orders/{orderId}` | Neon via `forTenant` | Scoped to `ctx.orgId`; missing or other-company IDs return identical `"Order not found."` error. |
| **Prompt** | `company_sales_brief` | Neon via `forTenant` (when `orderId` provided) | Scoped to `ctx.orgName`; refuses other companies' `orderId` with identical `"Order not found."` error. |
| **KV Cache** | `SETTINGS_KV` | Cloudflare Workers KV | Every key built exclusively with `tenantKey(ctx, "settings")` → `org:<orgId>:settings`. |
| **Auth / Web** | `/select-company`, `/consent`, `/invitations/accept` | D1 (`AUTH_DB`) | Validates signed OAuth query params, live Better Auth browser session, membership ownership, and verified-email match on invitation acceptance. |
| **Logs** | Console structured logs | Workers Logs | Logs `{ requestId, orgId, userId, tier, method }` only; zero business row payloads or secrets. |

---

## Invitation Acceptance Limitation (No Outbound Email)

Because Better Auth's organization HTTP endpoints expect a signed-in browser session rather than a connector OAuth access token, `invite_member` writes the invitation record directly inside the verified `TenantContext` after checking `isCompanyAdmin(ctx.role)` and returns a server acceptance URL (`/invitations/accept?id=<invitationId>`).

**Security limitation documented:** This server does not send outbound email. To prevent an attacker who guesses or intercepts an invitation link from joining a company, `GET /invitations/accept` and `POST /invitations/accept` **only accept an invitation for a signed-in user whose `emailVerified` flag is `true` AND whose verified email address matches `invitation.email` (case-insensitively)**, while the invitation is `pending` and unexpired. In production, pair this with an email verification provider so users cannot self-verify arbitrary email addresses.

---

## Cross-Tenant Isolation Test Results

Executed inside the Cloudflare Workers runtime (`workerd` via `@cloudflare/vitest-plugin`) using real Better Auth OAuth 2.1, real D1 (`AUTH_DB` with `0001_better_auth.sql` and `0002_tenants.sql`), real Workers KV (`SETTINGS_KV`), and distinct `HYPERDRIVE_SHARED` / `HYPERDRIVE_ENTERPRISE` bindings (`npm run typecheck` exited `0`; `npm test` passed `24 passed | 1 skipped` across `2` test files):

| Test Suite / Check | Result | What Was Proven |
| --- | --- | --- |
| `test/tenant-helpers.test.ts` (7 tests) | **PASS** | `tenantKey` prefixes `org:<orgId>:...` and rejects empty/colon/wildcard/traversal segments; `tenantObjectName` builds deterministic user & company DO names; `TenantEnvelope` strictly validates `{ orgId, userId, requestId }`; `resolveTenantHyperdrive` routes shared vs. enterprise bindings and refuses mismatches; `isCompanyAdmin` & CIMD redirect/SSRF guards pass. |
| Schema & tool-argument guards (2 tests) | **PASS** | Zero tools accept `org_id`, `orgId`, `company_id`, `user_id`, or `tenant_id`; no switch-company tool exists; passing an extra `org_id` argument to `list_orders` is rejected by strict Zod 4 schemas. |
| Shared vs. dedicated routing & tool isolation (4 tests) | **PASS** | Company A (`shared`) and Company C (`shared`) route through `HYPERDRIVE_SHARED`; Company B (`enterprise`) routes exclusively through `HYPERDRIVE_ENTERPRISE`; guessed order IDs across both tiers return identical `"Order not found."` errors; `create_order` transactionally copies `catalog_price` into `unit_price` and blocks cross-company customers/SKUs; pagination and `get_sales_summary` never leak cross-company rows. |
| Resources, prompts, and KV cache isolation (3 tests) | **PASS** | `resources/list` hides other companies' orders; `resources/read` on another company's `stockroom://orders/{orderId}` and `prompts/get` on `company_sales_brief` with another company's `orderId` fail with identical `"Order not found."`; `SETTINGS_KV` stores `org:<orgId>:settings` separately per company, hits cache on second read, and clears only the updated company's key on `update_company_settings`. |
| Planted-bug RLS proofs (3 local tests passed; 1 real-Postgres catalog check skipped until Neon `.dev.vars` is configured) | **PASS** *(local RLS harness)* | A query omitting `WHERE org_id = ...` inside `forTenant(ctxA, ...)` returns only Company A's rows; a query run outside `forTenant` returns zero rows (fail closed); writing another company's `org_id` throws RLS `42501` (`WITH CHECK`). Once Neon shared + enterprise connection strings are added to `.dev.vars`, re-run `npm test` to also activate the real-Postgres `pg_roles.rolbypassrls = false` and `pg_class.relforcerowsecurity = true` check. |
| Company lifecycle, picker, demotion & removal (5 tests) | **PASS** | Unauthenticated `/mcp` returns RFC 9728 `401` and bad browser origins return `403`; switching to a non-member company via `/api/auth/organization/set-active` fails; `/invitations/accept` rejects unauthenticated, unverified-email, and mismatched-email users (`403`) and accepts verified matching emails; two-company picker (`/select-company`) selects Company A without looping; non-admins receive `403 Forbidden` on all admin tools; demoted admins lose admin access on the very next call with the same token; removed members receive `403` on their very next call; cross-company `remove_member` returns `"Member not found in this company."`; last-admin removal is blocked. |

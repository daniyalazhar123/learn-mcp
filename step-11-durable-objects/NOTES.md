# Step 11: Per-User State with Durable Objects — NOTES

Live MCP URL: https://learn-mcp-step-11.smartydaniazhar234.workers.dev/mcp
Version ID: 21eba609-4202-49d9-b4f1-38d47be08879

> **Baseline note:** Step 11 starts from a clean copy of Step 10 (`step-10-skills-over-mcp/`) configured as `learn-mcp-step-11` (`compatibility_date: 2026-12-17`) with its own isolated D1 database, KV namespace, and Hyperdrive configs. All Step 01–10 capabilities (Better Auth + D1 OAuth/CIMD, Neon RLS + shared/enterprise routing, pgvector semantic search, MCP Apps widgets `OrdersTable`/`SalesChart`/`OrderForm`, and Skills over MCP `monthly-sales-review` + `company-playbook`) remain intact.

## Done when

The `learn-mcp-step-11` remote MCP server deploys on Cloudflare Workers with its own isolated Step 11 resources (D1, KV, Hyperdrive configs, and SQLite-backed `UserState` Durable Object), keeps `/mcp` completely stateless via `createMcpHandler`, routes every signed-in user exclusively to their own `UserState` Durable Object named via Step 07's `tenantObjectName(ctx, "user")` (`org:<orgId>:user:<userId>`, never from tool input), lets reps build, inspect, clear, and submit a draft order across multiple tool calls (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` saving through the shared Neon `create_order` transaction and clearing only after save), enforces an exact per-user write-tool rate limit of 20 calls/minute with a clear recoverable retry error (proven under truly simultaneous parallel calls), expires untouched drafts after 24 hours via a Durable Object alarm, passes all typechecks, unit tests, and cross-tenant isolation tests (including same `userId` in two different companies), and is verified live in both Claude and ChatGPT with `claude.png` and `chatgpt.png`.

**By the end I want to understand:** Why a stateless createMcpHandler paired with a per-user UserState Durable Object gives strong consistency for drafts and rate limits without reviving MCP protocol sessions or McpAgent.

---

## Four-Part Brief (Panaversity AI Method — Plan Pending Approval)

### 1. Outcome
Build and verify per-user strongly consistent state inside `learn-mcp-step-11` using a single SQLite-backed Cloudflare Durable Object class (`UserState`) bound to the same Worker that serves `/mcp`:
- **Stateless `/mcp` preserved:** Keep `createMcpHandler` (`agents/mcp/server`) created once at module level. Unlike the deprecated `McpAgent` pattern (one Durable Object per MCP session), `/mcp` stays stateless per the 2026-07-28 MCP spec, and `UserState` holds only strongly consistent application state keyed by verified identity (`org:<orgId>:user:<userId>`).
- **Durable Object (`UserState`):**
  - Exported from `src/index.ts`, bound as `USER_STATE` in `wrangler.jsonc` with `new_sqlite_classes: ["UserState"]` (SQLite storage backend — required for Workers Free plan per `docs/costs-and-cleanup.md`).
  - Accessed only through a helper using Step 07's `tenantObjectName(ctx, "user")` (`org:<orgId>:user:<userId>`). Never accepts `orgId` or `userId` from tool input.
  - Stores:
    1. **Draft order** (`customerId`, optional `orderDate`, `status`, line items `[{ productId, quantity }]`, `updatedAt`, `expiresAt`), persisted in DO storage.
    2. **Exact per-user rate limit** (sliding or fixed 60-second window, max **20 write-tool calls per user per minute**), checked atomically inside the single-threaded Durable Object so concurrent calls cannot race past the limit.
    3. **24-hour expiration alarm:** Every draft mutation sets/resets a DO alarm for `now + 24 hours`; when `alarm()` fires, any untouched expired draft is cleared cleanly. When idle with no requests, Cloudflare hibernates/evicts the object from memory while preserving its SQLite storage and scheduled alarm.
- **New Draft Order Tools (Zod 4 `z.object(...).strict()`, structured content + text summary, accurate annotations):**
  - `add_to_draft` (`readOnlyHint: false, destructiveHint: false, idempotentHint: false`): Adds/updates items (and customer/date/status) in the caller's `UserState` draft; resets 24h alarm; counts against write rate limit.
  - `view_draft` (`readOnlyHint: true, destructiveHint: false, idempotentHint: true`): Returns the caller's current draft (or empty draft state) with item count and expiry timestamp; read-only (does not consume write quota).
  - `clear_draft` (`readOnlyHint: false, destructiveHint: true, idempotentHint: true`): Empties the caller's draft and cancels/clears the draft alarm; counts against write rate limit.
  - `submit_draft` (`readOnlyHint: false, destructiveHint: false, idempotentHint: false`): Validates the non-empty draft, writes the order to Neon using the shared `create_order` transaction logic (`forTenant(ctx, ...)`), and clears the draft **only after** Neon confirms the order is saved (if Neon validation or insert fails, the draft is preserved so the user can fix and retry); counts against write rate limit.
- **Exact Per-User Rate Limit on ALL Write Tools:**
  - Enforced at the start of every write tool (`create_order`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`, `add_to_draft`, `clear_draft`, `submit_draft`).
  - When exceeded (>20 write calls in 60s), returns `isError: true` with a clear, recoverable message including remaining wait time (`retryAfterSeconds`) and reset timestamp so the model knows when to retry.

### 2. Context
- **Client & Business Reason (Stockroom's ask):** Sales reps build an order across several messages, and one customer's script once hammered the write tools. Stockroom wants a draft order that survives between messages and an exact per-user write-tool rate limit.
- **Authoritative Sources:** `step-11-durable-objects/README.md`, `AGENTS.md`, `docs/panaversity-ai-method.md`, `docs/agent-factory-stack.md`, `docs/costs-and-cleanup.md`, MCP 2026-07-28 spec, and Cloudflare Durable Objects official docs.
- **Existing Codebase Baseline:** Step 10 copied cleanly into `step-11-durable-objects/` (Step 07 `TenantContext` + `tenantObjectName`, Step 06 `create_order` Neon transaction, Step 08 pgvector, Step 09 React widgets, Step 10 Skills over MCP).

### 3. Format
- Clean, readable TypeScript (strict mode, ES modules, no unjustified `any`):
  - `src/user-state.ts`: `UserState` Durable Object class (draft CRUD, atomic 20/min rate limiter, 24h `alarm()` cleanup) + typed RPC/fetch helper + `getUserStateStub(ctx)`.
  - `src/index.ts`: Export `UserState` class alongside default Worker fetch handler.
  - `src/server.ts`: Extract shared Neon `createOrderInNeon(...)` helper used by both `create_order` and `submit_draft`; add `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`; apply rate-limit guard to every write tool.
  - `wrangler.jsonc`: Add `durable_objects.bindings` (`USER_STATE` -> `UserState`) and `migrations` (`tag: "v1"`, `new_sqlite_classes: ["UserState"]`).
  - `test/`: Add Durable Object unit & integration tests (same `userId` in two companies never share an object, multi-call draft flow, `submit_draft` preserves draft on Neon failure and clears only after success, 20/min rate limit enforced under `Promise.all` simultaneous calls with exact retry-after error, 24h alarm expiry test) while keeping all existing Step 07–10 isolation and skills tests green.

### 4. Constraints
- **Work ONLY in `step-11-durable-objects/`.** Never edit `step-08`, `step-10`, or any other step folder, and never edit bootcamp-owned files (`README.md`, `AGENTS.md`, `SUBMITTING.md`, `.claude/skills/`).
- **No Step 11 code written until user approves this brief.**
- **Isolated Step 11 resources only:** Deploy as `learn-mcp-step-11` with its own D1, KV, and Hyperdrive configs (query caching disabled). Never silently reuse Step 10 IDs or rename the Worker.
- **Never delete any Neon branch.** Never commit, tag, push, or deploy without explicit user approval.
- **No secrets in code or git:** `.dev.vars` stays git-ignored; `.dev.vars.example` has placeholders only.
- **Workers Free plan compatibility:** Use SQLite-backed Durable Objects (`new_sqlite_classes`), never legacy KV-backed DOs.

---

## Pass-or-Fail Checks

- [x] **Step 11 Isolation & Infrastructure (local config ready; deploy pending approval):** Configured as `learn-mcp-step-11` (`compatibility_date: 2026-12-17`) with its own D1 (`learn-mcp-step-11-auth`, local & remote auth migrations applied), own KV (`learn-mcp-step-11-SETTINGS_KV`), own `HYPERDRIVE_SHARED` (`learn-mcp-step-11-shared`, `caching.disabled: true` verified), approved Option C reuse of `HYPERDRIVE_ENTERPRISE` (`78bf206f15344c1d93a9fdb684cbc5f3`, `caching.disabled: true` verified, due to the 10-Hyperdrive Cloudflare account limit `[code: 2019]`), and SQLite-backed `UserState` Durable Object (`new_sqlite_classes: ["UserState"]`). No Neon branches deleted.
- [x] **Stateless `/mcp` Handler Preserved:** `createMcpHandler` stays stateless at module level (no `McpAgent`, no protocol sessions, no in-memory cross-request state).
- [x] **Tenant & User Isolation for Durable Objects (CRITICAL):** Every `UserState` stub is addressed strictly through `getUserStateStub(ctx)` -> `tenantObjectName(ctx, "user")` (`org:<orgId>:user:<userId>`) from verified `TenantContext`, never from tool input; `test/durable-objects.test.ts` proves two users with the exact same `userId` in different companies never share a `UserState` object; full Step 07–10 cross-tenant suite passes (`24/24`).
- [x] **Draft Order Lifecycle Tools:** `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft` validate inputs with Zod 4 `z.object(...).strict()`, set accurate tool annotations, return text summary + structured content, and `submit_draft` writes to Neon via the shared `createOrderInNeon` transaction and clears the draft **only after** Neon save succeeds (preserving draft on error).
- [x] **Exact Per-User Write Rate Limit (20/min):** Enforced synchronously via embedded SQLite inside `UserState` at the start of all 9 write tools (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`); returns a clear, recoverable `isError: true` response telling the model when to retry; proven in `test/durable-objects.test.ts` by firing 25 truly simultaneous (`Promise.all`) write calls where exactly 20 succeed and 5 return retry guidance while reads (`view_draft`) and other users remain unblocked.
- [x] **24-Hour Stale Draft Alarm:** `UserState` sets/resets an alarm for 24 hours on draft updates, preserves non-expired drafts on early alarm wakeup, clears stale drafts in `alarm()`, and cancels the alarm on `clearDraft()`, all verified in `test/durable-objects.test.ts`.
- [x] **Existing Capabilities Intact:** Step 08 semantic search, Step 09 MCP Apps widgets (`OrdersTable`, `SalesChart`, `OrderForm`), and Step 10 skills (`monthly-sales-review`, `company-playbook`) remain intact and passing tests.
- [x] **Typecheck & Tests Pass (Unit / Workers-Runtime):** `npm run typecheck` **PASS** (`wrangler types && tsc && tsc -p tsconfig.widgets.json`); `npm test` **PASS** — **4 test files passed (4/4), 40 passed | 1 skipped (41)** (`skills-unit` 4/4, `tenant-helpers` 7/7, `durable-objects` 5/5, `isolation` 24/24; 1 skipped = explicit `RUN_LIVE_NEON_TESTS=1` live-Postgres check).
- [x] **Secrets & Repo Hygiene:** `.dev.vars` is git-ignored (`.dev.vars.example` only); `step-11-durable-objects/README.md` untouched; no other step folders touched.
- [x] **Live Neon RLS Fixed & Verified (Ready for Deploy Approval):** Recorded and applied idempotent migration `db/migrations/0008_enforce_shared_rls.sql` ONLY to `step-09-shared` (`step-09-enterprise` untouched); read-only RLS audit confirmed **9/9 business tables `enabled=true forced=true` (11 policies)** on both branches, and `RUN_LIVE_NEON_TESTS=1 npm test` passed **41/41 (0 skipped, 0 failed)**.
- [x] **Live Deploy & Cross-Client Verification:** Deployed `learn-mcp-step-11` (Version ID `21eba609-4202-49d9-b4f1-38d47be08879`) and verified live in **Claude** and **ChatGPT**: add_to_draft, view_draft, add more, submit_draft, and view_draft confirmed draft cleared after submit in both clients.
- [x] **Submission Artifacts:** `claude.png` and `chatgpt.png` committed in `step-11-durable-objects/` (cropped of private info), `NOTES.md` starts with live `/mcp` URL and ends with 3 personal Reflection lines, committed by hand in GitHub Desktop, tagged `step-11-done`, pushed to fork, and submission form updated.

---

## Infrastructure (Step 11 — Deployed, Pending Live Client Testing & Commit)

- **Cloudflare Account (verified via `npx wrangler whoami`):** `Smartydaniazhar234@gmail.com's Account` (`f0fda7b532abf1a40bd4a370e4cc49bd`, `smartydaniazhar234@gmail.com`)
- **Worker Name:** `learn-mcp-step-11` (`compatibility_date: 2026-12-17`) — **DEPLOYED**
  - **Live MCP URL:** `https://learn-mcp-step-11.smartydaniazhar234.workers.dev/mcp`
  - **Active Version ID:** `21eba609-4202-49d9-b4f1-38d47be08879` (upload version `d2eb1666-0078-4fc3-ad0a-7896697e07de` + `BETTER_AUTH_SECRET` secret change)
  - **Upload Size:** `4798.21 KiB / gzip: 927.30 KiB` (Worker Startup Time: `200 ms`)
  - **Secrets:** `BETTER_AUTH_SECRET` verified via `wrangler secret list` (`secret_text`); unauthenticated `/mcp` verified HTTP `401` with `WWW-Authenticate` header.
- **D1 (`AUTH_DB`):** `learn-mcp-step-11-auth` (`bcf5598d-c2b8-4040-86c3-1ec8ef71951c`, #8 of 10 free-plan D1 DBs; `0001_better_auth.sql` and `0002_tenants.sql` applied both `--local` and `--remote`)
- **KV (`SETTINGS_KV`):** `learn-mcp-step-11-SETTINGS_KV` (`936b5babe6594d7fb85cf969c2afb718`)
- **Durable Object (`USER_STATE`):** SQLite-backed `UserState` class (`src/user-state.ts`, re-exported in `src/index.ts`, Wrangler migration `tag: "v1"`, `new_sqlite_classes: ["UserState"]`).
- **Neon Branches:** No branches deleted (10-branch free limit full). Step 11 uses existing `step-09-shared` and `step-09-enterprise` branches (Step 11 introduces no Neon schema changes).
- **Hyperdrive Configs (query caching disabled, user `stockroom_connector`):**
  - `HYPERDRIVE_SHARED`: `1c23b81eee614973bce06a5b61f37e96` (`learn-mcp-step-11-shared` -> Neon `step-09-shared`, **brand-new Step 11 config**, verified `caching.disabled: true`)
  - `HYPERDRIVE_ENTERPRISE`: `78bf206f15344c1d93a9fdb684cbc5f3` (`learn-mcp-step-10-enterprise` -> Neon `step-09-enterprise`, **explicitly reused per Option C** because the Cloudflare account reached its 10-Hyperdrive limit `[code: 2019]` and points to the exact same Neon branch; verified `caching.disabled: true`)
- **Local `.dev.vars`:** Created fresh in `step-11-durable-objects/.dev.vars` (git-ignored) with a newly generated 32-byte `BETTER_AUTH_SECRET`.

---

## Neon RLS Fix & Read-Only Audit (9/9 Verified)

- **Recorded Migration:** `db/migrations/0008_enforce_shared_rls.sql` (idempotent `ENABLE + FORCE ROW LEVEL SECURITY` and `tenant_isolation` policy on `categories`, `company_settings`, `customers`, `order_items`, `orders`, `products`; no `DROP TABLE`, no data changes).
- **Applied Scope:** Applied ONLY to `step-09-shared` via `scripts/migrate.mjs` (`[step-09-shared] applied: 0008_enforce_shared_rls.sql | skipped: 7`). `step-09-enterprise` was NOT touched.
- **Post-Fix Read-Only Audit (`pg_roles`, `pg_class`, `pg_policies`):**
  - **Roles (both branches):** `stockroom_connector` has `rolbypassrls = false, rolsuper = false` ✅.
  - **`step-09-shared`:** **9/9** business tables (`categories`, `company_playbooks`, `company_settings`, `customers`, `order_items`, `orders`, `policy_documents`, `policy_passages`, `products`) have `RLS enabled = true`, `RLS forced = true`, and `11` policies — matching `step-09-enterprise` exactly ✅.
  - **`step-09-enterprise`:** **9/9** business tables `RLS enabled = true`, `RLS forced = true`, `11` policies (untouched) ✅.

---

## Verification Results (Unit / Workers-Runtime & Live Neon)

- **`npm run typecheck`:** **PASS** (`wrangler types && tsc && tsc -p tsconfig.widgets.json`; generated `USER_STATE: DurableObjectNamespace<import("./src/index").UserState>` cleanly).
- **`npm test` (offline Workers-runtime unit & integration suite):** **PASS** — `4 passed (4)` test files, `40 passed | 1 skipped (41)` tests (`skills-unit` 4/4, `tenant-helpers` 7/7, `durable-objects` 5/5, `isolation` 24/24 + 1 skipped live-Postgres check).
- **`RUN_LIVE_NEON_TESTS=1 npm test` (live Neon Postgres + Workers runtime):** **PASS** — **`4 passed (4)` test files, `41 passed (41)` tests (0 failed, 0 skipped)**, including all 4 real-Postgres RLS defense-in-depth proofs (`omitted WHERE org_id`, `fail-closed without app.tenant_id`, `WITH CHECK cross-tenant write block`, and `rolbypassrls = false` + `FORCE RLS` on every business table).

---

## Reflection

- **Learned:** /mcp stays stateless, but per-user state lives in a SQLite-backed UserState Durable Object named org:<orgId>:user:<userId> from verified identity, never from tool input. That makes the draft and the exact 20/min write rate limit strongly consistent, and submit_draft clears the draft only after Neon saves the order.
- **Hard:** Live test first failed because Personal's Company in the new Step 11 D1 had 0 customers and 0 products on Neon. I had to seed only that orgId on step-09-shared, and fix the seed script because neondb_owner bypasses RLS and was reading other orgs' category names.
- **Next on my own:** Test the rate limit live by firing more than 20 write calls in one minute and checking the retry-after error, and check a draft really expires after 24 hours via the alarm.

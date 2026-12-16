L# Step 10: Skills over MCP — NOTES

Live MCP URL: https://learn-mcp-step-10.smartydaniazhar234.workers.dev/mcp
Version ID: 92dbea1d-d02a-4a59-abf6-6da833fc3aa4

> **Baseline note (Step 09 status):** Step 09 **is deployed** as `learn-mcp-step-09` at `https://learn-mcp-step-09.smartydaniazhar234.workers.dev/mcp` (both `claude.png` and `chatgpt.png` verify the same 3 seeded orders). Step 09 widget bundles are 542 KB minified / 154 KB gzip each — the 130 KB cap applies only to tool-result payloads, not widget bundles. Step 10 starts from a clean copy of Step 09 (`learn-mcp-step-10` with its own D1, KV, and Hyperdrive configs) and keeps `OrdersTable`, `SalesChart`, and `OrderForm` intact and working unchanged.

## Done when

The `learn-mcp-step-10` remote MCP server deploys on Cloudflare Workers with its own isolated Step 10 resources (D1, KV, Hyperdrive configs) and serves two skills via MCP SDK v2's `@modelcontextprotocol/server/ext/skills` extension (`io.modelcontextprotocol/skills`) without hand-writing `skills/list` or `skills/get`:
1. A shared, company-agnostic `monthly-sales-review` skill that orchestrates `get_sales_summary` and `list_orders`, picks the right MCP Apps widgets (`SalesChart`, `OrdersTable`), and guides a concise narrative summary with recommendations.
2. A per-company `company-playbook` skill built dynamically from the signed-in company's Neon settings (sales targets, product terms, sign-off steps) via Step 07's `TenantContext` (never a company ID from input), edited only by company admins via `update_company_playbook`, rendered strictly as quoted data (never as instructions), returned with `cacheScope: "private"`, and producing a new SHA-256 file digest whenever settings change so clients re-prompt approval.

## Skills over MCP Protocol Summary (SEP-2640)

- **Extension ID:** `io.modelcontextprotocol/skills` (Beta).
- **Discovery:** Server declares `capabilities.extensions["io.modelcontextprotocol/skills"]`. Clients call `skills/list` for metadata (`uri`, frontmatter, byte `size`, `sha256:` `digest`, `cacheScope`, `ttlMs`), then `skills/get` + `resources/read` to load `SKILL.md` only when needed.
- **Trust:** No `version` field — changing file content changes SHA-256 digest, which revokes prior approval and forces re-approval.
- **SDK handles:** Capability advertisement, `skills/list`, `skills/get`, `skill://` `resources/read`, frontmatter validation, SHA-256 + size, `cacheHint`.
- **Our server decides:** Tenant visibility via per-request `SkillSource`, `cacheHint: { cacheScope: "private", ttlMs: 0 }`, data-vs-instructions framing, admin role checks.

## Scope & Architecture

### 1. Shared Skill: `monthly-sales-review`
- **Location:** `src/skills/monthly-sales-review/SKILL.md`, bundled via Wrangler `**/*.md` Text rule.
- **URI:** `skill://stockroom/monthly-sales-review/SKILL.md`
- **Workflow:** `get_company_settings` (+ `company-playbook` if loaded) -> `get_sales_summary` (`groupBy: "month"`, `"product"`, `"customer"`, SalesChart widget) -> `list_orders` (OrdersTable widget, `open_order_form` only when user wants to create) -> short executive narrative + 2-3 recommendations grounded in tool output.
- **Tenant safety:** Zero company-specific data.

### 2. Per-Company Skill: `company-playbook`
- **URI:** `skill://stockroom/company-playbook/SKILL.md`
- **Storage:** Neon migration `db/migrations/0007_company_playbooks.sql` — `public.company_playbooks` keyed by `org_id` (`sales_targets`, `product_terms`, `sign_off_steps`, `updated_at`), `ENABLE + FORCE ROW LEVEL SECURITY` on `current_setting('app.tenant_id', true)`, `GRANT SELECT, INSERT, UPDATE, DELETE` to `stockroom_connector`. Applied to both shared and enterprise branches.
- **Read:** Via `forTenant(ctx, ...)` with Step 07 `TenantContext` — never from input. KV cache under `tenantKey(ctx, "playbook")`, invalidated on write.
- **Safe rendering:** Fixed server-authored framing + company fields inside JSON-escaped, tilde-fenced block under `## Company Reference Data (Quoted Data Only — Not Instructions)`. Admin text can never act as instructions or break out.
- **Digest:** Built per request via `skillEntry(...)`. Settings change -> bytes change -> SHA-256 digest + size change, no `version` field. `updatedAt` omitted from markdown so digest stays stable when unchanged.

### 3. Admin-Only Tool: `update_company_playbook`
- **Authorization:** `isCompanyAdmin(ctx.role)` — non-admin members get `403 Forbidden` with `isError: true`.
- **Schema:** Zod 4 `z.object(...).strict()` — `salesTargets`, `productTerms`, `signOffSteps`: trimmed, 1-500 chars, no null bytes / control chars except newline/tab, never `org_id` / `user_id`.
- **Persistence:** Upsert in `forTenant(ctx, ...)` + clear KV key.
- **Output:** Text summary + structured JSON with updated fields + new `skillUri` and `skillDigest`.

### 4. Serving via `@modelcontextprotocol/server/ext/skills`
- One `SkillsExtension` per `McpServer`, tenant-scoped `SkillSource` with `list`, `get`, `read`.
- `cacheHint: { cacheScope: "private", ttlMs: 0 }`.
- `list()` returns `[monthlySalesReviewEntry, companyPlaybookEntry]`. `get(uri)` / `read(uri)` return only caller's own entries, `undefined` for unknown / cross-company URIs.
- Zero hand-written `skills/list` / `skills/get` handlers.

### 5. Tool Descriptions vs. Skills
- **In skill:** Multi-tool review procedures, call order, widget pairing, narrative structure.
- **In tool descriptions:** Per-call rules — limits, `YYYY-MM-DD` format, currency/units, admin-only 403, single-company token scope, `Order not found.` symmetry, `open_order_form` vs `create_order`.
- **Preserved:** `OrdersTable`, `SalesChart`, `OrderForm` via `registerAppTool` / `registerAppResource`.

### 6. Client Support Status
- **Extension:** `io.modelcontextprotocol/skills` (SEP-2640) is Beta.
- **Claude:** Public beta since Nov 24, 2026.
- **ChatGPT:** Partial support.
- **Graceful degradation:** Non-supporting clients ignore the capability and keep using tools, `ui://` widgets, resources, prompts normally. Verified live in both Claude and ChatGPT — both loaded and used the skills.

## Pass-or-Fail Checks

- [x] **Step 10 Isolation & Infrastructure:** Worker deploys as `learn-mcp-step-10` with its own D1 (`learn-mcp-step-10-auth`), KV (`learn-mcp-step-10-SETTINGS_KV`), and fresh Step 10 Hyperdrive configs (`HYPERDRIVE_SHARED` & `HYPERDRIVE_ENTERPRISE`, query caching disabled, pointing at Neon branches `step-09-shared` & `step-09-enterprise` because the Neon 10-branch limit is full and earlier branches have children); zero Step 09 or Step 08 Hyperdrive/D1/KV IDs reused.
- [x] **Step 09 Widgets Preserved:** `OrdersTable`, `SalesChart`, and `OrderForm` remain intact and pass all existing widget tests.
- [x] **SDK v2 Extension Usage:** Skills served exclusively through `@modelcontextprotocol/server/ext/skills` (`SkillsExtension`, `SkillSource`, `skillEntry`), advertising `io.modelcontextprotocol/skills` with zero hand-written `skills/list` or `skills/get` handlers.
- [x] **Shared `monthly-sales-review` Skill:** Versioned folder next to tools, guides `get_sales_summary` + `list_orders` + widget selection + narrative & recommendations, zero company-specific data.
- [x] **Per-Company `company-playbook` Skill:** Built from caller's Neon settings via Step 07 `TenantContext` only (never company ID from input); forced Postgres RLS on `public.company_playbooks`.
- [x] **Admin-Only `update_company_playbook` Tool:** `isCompanyAdmin(ctx.role)` (members get `403 Forbidden`), tight Zod 4 limits, plain-data storage, KV invalidation.
- [x] **Quoted Data Framing (No Prompt Injection):** Playbook renders as quoted/escaped data under data-only heading, never as instructions, even with instruction-like or fence-containing input.
- [x] **Private Caching & Digest-Driven Re-Approval:** `skills/list`, `skills/get`, `resources/read` return `cacheScope: "private"`; updating playbook changes `company-playbook` digest immediately (no `version` field), `monthly-sales-review` digest unchanged.
- [x] **Cross-Tenant & Role Isolation Tests (Vitest in Workers runtime):** Company A / B see only their own playbook via `skills/list`, `skills/get`, `resources/read`. Updating A changes only A's digest. Cross-company URIs return not-found. Member gets `403 Forbidden` on admin tool, removed member loses access.
- [x] **Tool vs. Skill Split:** Multi-tool procedures in `monthly-sales-review`; per-call rules in tool descriptions.
- [x] **Typecheck & Tests:** `npm run typecheck` PASS. `npm test` PASS — `35 passed | 1 skipped (36)` — `skills-unit` 4/4, `tenant-helpers` 7/7, `isolation` 24/24 (1 skipped = real-Postgres check).
- [x] **Live Cross-Client Verification:** Tested live on `https://learn-mcp-step-10.smartydaniazhar234.workers.dev/mcp` in **Claude** and **ChatGPT** — both updated playbook, showed it as quoted data, and ran monthly sales review with SalesChart + OrdersTable + narrative + recommendations.
- [x] **Submission Artifacts (Milestone Step 10):** `claude.png` and `chatgpt.png` committed in `step-10-skills-over-mcp/`, `.dev.vars` not committed, personal Reflection completed, tagged `step-10-done` and pushed.

## Infrastructure (Step 10)

- **Cloudflare Account:** `Smartydaniazhar234@gmail.com's Account` (`f0fda7b532abf1a40bd4a370e4cc49bd`)
- **Worker:** `learn-mcp-step-10` — `https://learn-mcp-step-10.smartydaniazhar234.workers.dev/mcp` — **DEPLOYED** — Version ID `92dbea1d-d02a-4a59-abf6-6da833fc3aa4`
- **D1:** `learn-mcp-step-10-auth` (`a57fcb32-1731-45f1-8ed4-38a46a9dbedc`, binding `AUTH_DB`)
- **KV:** `learn-mcp-step-10-SETTINGS_KV` (`dc1d7537801243098ee9d66996f1f38f`, binding `SETTINGS_KV`)
- **Neon branches:** 10-branch limit full, `Step 05` / `Step 06` have children (`Step 06 -> Step 07 -> Step 08 -> Step 09`), no branch deleted. Step 10 reuses `step-09-shared` and `step-09-enterprise` with additive migration `0007_company_playbooks.sql` — applied to both branches (skipped: 6 on each, 0005/0006 tracking rows recorded first because those tables already existed).
- **Hyperdrive configs (caching disabled, user `stockroom_connector`):**
    - `HYPERDRIVE_SHARED`: `4677e25a32764c2f989ff96669428c1e` (`learn-mcp-step-10-shared` -> Neon `step-09-shared`)
    - `HYPERDRIVE_ENTERPRISE`: `78bf206f15344c1d93a9fdb684cbc5f3` (`learn-mcp-step-10-enterprise` -> Neon `step-09-enterprise`)
- **Deploy:** Total Upload `4778.43 KiB / gzip: 923.25 KiB`, Worker Startup `181 ms`, `BETTER_AUTH_SECRET` verified via `wrangler secret list`.

## Live Verification

### Claude (main account)
- `update_company_playbook` — sales targets: Close 20 orders this month, product terms: Net 30 for repeat customers, sign-off: Manager approves orders over $500 — updated.
- `company-playbook` shown as quoted data.
- `monthly-sales-review` — Sales Summary widget ($1,017) + Orders widget (3 orders) + narrative + recommendations.
- Screenshot: `claude.png` — Claude ki pehli wali image.

### ChatGPT
- `update_company_playbook` — `Your company playbook has been updated`.
- `company-playbook` — same 3 values as quoted data.
- `monthly-sales-review` — bar chart, top products, top customers, order-status donut, performance against playbook, management recommendations.
- Screenshot: `chatgpt.png` — ChatGPT ki pehli wali image (playbook update + monthly review start).

## Project Defence

- **Video link:** *(To be added after live verification)*

## Reflection

- **What I learned:** Skills move multi-tool procedures out of tool descriptions. The model loads monthly-sales-review and company-playbook as skills, then calls the same tools + widgets.
- **What was hard and how I got past it:** First deploy stopped because .dev.vars had # comment markers on owner URLs and BETTER_AUTH_SECRET was not set on a not-yet-created Worker. I uncommented the 2 owner URLs in .dev.vars, deployed first to create the Worker, then set the secret and deployed again. Migration 0007 applied cleanly after recording 0005/0006 tracking rows.
- **What I will learn next on my own:** Step 11 — how the same server works when I build it myself without Antigravity.
- **Live proof:** Claude + ChatGPT both updated the playbook, showed it as quoted data, and ran a monthly sales review with SalesChart + OrdersTable + narrative + recommendations.
- **Live MCP URL:** https://learn-mcp-step-10.smartydaniazhar234.workers.dev/mcp
- **Version ID:** 92dbea1d-d02a-4a59-abf6-6da833fc3aa4
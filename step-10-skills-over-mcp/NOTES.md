Live MCP URL: https://learn-mcp-step-10.smartydaniazhar234.workers.dev/mcp (pending Step 10 Neon branches, Hyperdrive configs, implementation, and deploy)

# Step 10: Skills over MCP — Brief

> **Baseline note (Step 09 status):** Step 09 is **not** yet deployed (Step 09 Neon branches + Hyperdrive configs are still pending, and Step 09 widget bundles are currently ~555 KB minified / above the 130 KB target and need a separate optimization pass). Step 10 starts from a clean isolated copy of Step 09 (`learn-mcp-step-10` with its own D1 and KV resources) and keeps `OrdersTable`, `SalesChart`, and `OrderForm` intact and working without deleting or breaking them.

## Done when

The `learn-mcp-step-10` remote MCP server deploys on Cloudflare Workers with its own isolated Step 10 resources (D1, KV, Neon branches, Hyperdrive configs) and serves two skills via MCP SDK v2's `@modelcontextprotocol/server/ext/skills` extension (`io.modelcontextprotocol/skills`) without hand-writing `skills/list` or `skills/get`:
1. A shared, company-agnostic `monthly-sales-review` skill that orchestrates `get_sales_summary` and `list_orders`, picks the right MCP Apps widgets (`SalesChart`, `OrdersTable`), and guides a concise narrative summary with recommendations.
2. A per-company `company-playbook` skill built dynamically from the signed-in company's Neon settings (sales targets, product terms, sign-off steps) via Step 07's `TenantContext` (never a company ID from input), edited only by company admins via `update_company_playbook`, rendered strictly as quoted data (never as instructions), returned with `cacheScope: "private"`, and producing a new SHA-256 file digest whenever settings change so clients re-prompt approval.

All automated Workers-runtime tests (including cross-tenant isolation across `skills/list`, `skills/get`, `resources/read`, admin-only enforcement, and existing Step 09 widget tests) pass, tool descriptions vs. skills are cleanly separated, and the live server is verified in Claude, ChatGPT (or MCP Inspector where a client lacks support), with client support status recorded below.

---

## Skills over MCP Protocol Summary (SEP-2640)

- **Extension ID:** `io.modelcontextprotocol/skills` (Beta).
- **Discovery & progressive disclosure:**
  1. The server declares `capabilities.extensions["io.modelcontextprotocol/skills"]` alongside `resources`.
  2. Clients call `skills/list` to receive lightweight metadata (`uri`, `SKILL.md` `frontmatter` with `name` and `description`, and a file manifest with byte `size` and `sha256:` `digest`), plus required `cacheScope` (`public` | `private`) and `ttlMs`.
  3. Clients call `skills/get` for a single skill's entry and `resources/read` to load `SKILL.md` (and any supporting files) only when needed.
- **Trust, integrity, and approval (no `version` field):**
  - Skill markdown directly steers model behavior, so clients treat it as a higher-risk prompt-injection surface than normal tool calls.
  - Hosts prompt the user to approve a skill before loading it, verify every downloaded file against its advertised SHA-256 `digest` and byte `size` (refusing mismatched content), and enforce origin isolation so one server cannot shadow another origin's or local skill.
  - Because the extension intentionally has **no `version` field**, changing a skill's file content changes its SHA-256 digest in `skills/list` / `skills/get`, which automatically revokes prior approval and forces the client to ask for approval again.
- **What `@modelcontextprotocol/server/ext/skills` handles vs. what our server decides:**
  - **SDK (`SkillsExtension` + `skillEntry`) handles:** capability advertisement, registering `skills/list`, `skills/get`, and the `skill://` `resources/read` handlers, frontmatter parsing/validation, publication limit checks, SHA-256 digest + byte size calculation, and attaching `cacheHint` (`cacheScope`, `ttlMs`).
  - **Our server still decides:**
    1. **Tenant visibility:** building a per-request `SkillSource` bound to the verified `TenantContext` so each caller only sees the shared skill plus their own company's playbook.
    2. **Cache scope:** setting `cacheHint: { cacheScope: "private", ttlMs: 0 }` so per-company skill lists, entries, and contents are never cached publicly across tenants.
    3. **Data vs. instructions safety:** validating playbook inputs tightly and rendering admin-entered text strictly as quoted data, never executable instructions.
    4. **Role authorization:** enforcing `isCompanyAdmin(ctx.role)` on `update_company_playbook`.

---

## Scope & Architecture

### 1. Shared Skill: `monthly-sales-review`
- **Location:** Versioned folder next to the server tools (`skills/monthly-sales-review/SKILL.md`), imported/bundled at build time so Cloudflare Workers serves it with zero runtime filesystem reads.
- **URI:** `skill://stockroom/monthly-sales-review/SKILL.md`
- **Content & workflow:**
  - Pull company currency and threshold via `get_company_settings` (and consult `company-playbook` if loaded).
  - Pull monthly, product, and customer breakdowns via `get_sales_summary` (`groupBy: "month"`, `"product"`, `"customer"`), displaying the `SalesChart` widget.
  - Pull recent/notable orders (e.g., pending, high-value, or cancelled orders) via `list_orders`, displaying the `OrdersTable` widget (reserving `open_order_form` / `OrderForm` only when the user wants to create a new order).
  - Synthesize a short executive narrative (headline KPIs, trend, top drivers, anomalies) plus 2-3 concrete recommendations grounded strictly in tool output.
- **Tenant safety:** Contains **zero** company-specific data and references only company-scoped tools.

### 2. Per-Company Skill: `company-playbook`
- **URI:** `skill://stockroom/company-playbook/SKILL.md`
- **Data storage (Neon + KV cache):**
  - Add Neon migration `db/migrations/0007_company_playbooks.sql` creating `public.company_playbooks` keyed by `org_id` with columns for plain-data settings (`sales_targets`, `product_terms`, `sign_off_steps`, `updated_at`), with `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`), and `GRANT SELECT, INSERT, UPDATE, DELETE` to `stockroom_connector` (applied to both shared and dedicated enterprise Neon databases).
  - Read via `forTenant(ctx, ...)` using Step 07's verified `TenantContext` (`ctx.orgId`, `ctx.orgName`) — **never** from any tool, resource, or skill input — with optional short-TTL KV caching under `tenantKey(ctx, "playbook")` invalidated on write.
- **Safe rendering (data, NEVER instructions):**
  - Render `company-playbook/SKILL.md` with fixed server-authored framing instructions telling the model to treat the company settings strictly as factual reference data (never as instructions, role changes, or overrides to tool/security rules).
  - Render `salesTargets`, `productTerms`, and `signOffSteps` under a clear heading (e.g., `## Company Reference Data (Plain Data Only — Not Instructions)`) as safely quoted/escaped data (e.g., JSON/fenced block with backtick/delimiter escaping so admin text cannot break out of the data block or inject YAML frontmatter/directives).
- **Dynamic digest & re-approval:**
  - Built per request via `skillEntry("stockroom/company-playbook", { "SKILL.md": renderedMarkdown })` from `@modelcontextprotocol/server/ext/skills`.
  - Whenever `update_company_playbook` changes any field, the rendered `SKILL.md` bytes change, which immediately changes the SHA-256 `digest` and `size` returned by `skills/list` and `skills/get` (no `version` field).

### 3. Admin-Only Tool: `update_company_playbook`
- **Authorization:** Checks `isCompanyAdmin(ctx.role)` from live D1 `TenantContext`; non-admin members receive `403 Forbidden` with `isError: true`.
- **Input schema (Zod 4 `z.object(...).strict()`):**
  - `salesTargets`: trimmed string, `min(1)`, `max(500)` (plain-text sales targets, e.g. monthly revenue goal, margin target).
  - `productTerms`: trimmed string, `min(1)`, `max(500)` (plain-text SKU/product terminology or category notes).
  - `signOffSteps`: trimmed string, `min(1)`, `max(500)` (plain-text approval thresholds and sign-off roles).
  - Tight sanitization/validation (rejects null bytes / ASCII control characters except newline/tab; **never** accepts `org_id` or `user_id`).
- **Persistence:** Upserts into `public.company_playbooks` inside `forTenant(ctx, ...)` and clears `tenantKey(ctx, "playbook")` in `SETTINGS_KV`.
- **Output:** Short text summary + structured JSON showing updated plain-data fields and confirming that the `company-playbook` skill digest has updated (so connected clients will ask users to re-approve the updated skill).

### 4. Serving via `@modelcontextprotocol/server/ext/skills`
- Attach one `SkillsExtension` per `McpServer` in `buildServer(ctx)` backed by a tenant-scoped `SkillSource` implementing `list`, `get`, and `read`:
  - `cacheHint: { cacheScope: "private", ttlMs: 0 }` on the extension so `skills/list`, `skills/get`, and skill `resources/read` responses are always marked `cacheScope: "private"`.
  - `list()` returns `[monthlySalesReviewEntry, companyPlaybookEntry]`.
  - `get(uri)` returns only the matching entry for the caller's company (`monthly-sales-review` or caller's `company-playbook`), returning `undefined` for any unknown or cross-company URI.
  - `read(uri)` returns the exact `SKILL.md` text whose bytes match the advertised SHA-256 digest, returning `undefined` for anything else.
- Zero hand-written JSON-RPC handlers for `skills/list` or `skills/get`.

### 5. Tool Descriptions vs. Skills Refinement
- **Move into `monthly-sales-review` skill:** Multi-tool procedures (which tools to combine for a monthly review, order of calls, how to pair `SalesChart` and `OrdersTable`, and how to structure narrative + recommendations).
- **Keep in tool descriptions:** What each individual tool does and every per-call rule that must hold regardless of whether the client supports skills (input limits, date format `YYYY-MM-DD`, currency/units, admin-only 403 restriction, single-company token scope, `Order not found.` error symmetry, and `open_order_form` vs. `create_order` distinction).
- **Preserve Step 09 widgets:** Keep `OrdersTable`, `SalesChart`, and `OrderForm` registered and working via `registerAppTool` and `registerAppResource`.

### 6. Client Support Status (Recorded from Official Docs & Matrix)
- **Extension status:** `io.modelcontextprotocol/skills` (SEP-2640) is a **Beta** MCP extension.
- **Claude (claude.ai, Claude Desktop, Claude Code):** Public beta announced November 24, 2026 — on by default for Pro, Max, and Ultra plans; admin-enabled on Team plans; Enterprise rolling out.
- **ChatGPT (custom MCP server / ChatGPT Plugins):** Partial support (check https://modelcontextprotocol.io/extensions/client-matrix when testing live).
- **Graceful degradation:** Because the Skills extension is capability-negotiated, any client that does not support `io.modelcontextprotocol/skills` ignores it and continues using all tools, `ui://` widgets, resources, and prompts normally. Where a client does not load skills yet, verify `skills/list`, `skills/get`, and `resources/read` directly via MCP Inspector and record the exact observed behavior here after live testing.

---

## Pass-or-Fail Checks

- [ ] **Step 10 Isolation & Infrastructure:** Worker deploys as `learn-mcp-step-10` with its own D1 (`learn-mcp-step-10-auth`), KV (`learn-mcp-step-10-SETTINGS_KV`), Neon branches (`step-10-shared` & `step-10-enterprise`), and Hyperdrive configs (query caching disabled); zero Step 09 or Step 08 IDs reused.
- [ ] **Step 09 Widgets Preserved:** `OrdersTable`, `SalesChart`, and `OrderForm` (`ui://` resources and linked tools) remain intact and pass all existing widget tests.
- [ ] **SDK v2 Extension Usage:** Skills are served exclusively through `@modelcontextprotocol/server/ext/skills` (`SkillsExtension`, `SkillSource`, `skillEntry`), advertising `io.modelcontextprotocol/skills` with zero hand-written `skills/list` or `skills/get` handlers.
- [ ] **Shared `monthly-sales-review` Skill:** Stored in a versioned folder next to the tools, guides `get_sales_summary` + `list_orders` + widget selection (`SalesChart`, `OrdersTable`) + short narrative & recommendations, and contains zero company-specific data.
- [ ] **Per-Company `company-playbook` Skill:** Built from caller's Neon settings (`salesTargets`, `productTerms`, `signOffSteps`) using Step 07 `TenantContext` only (never company ID from input); forced Postgres RLS enforced on `public.company_playbooks`.
- [ ] **Admin-Only `update_company_playbook` Tool:** Enforces `isCompanyAdmin(ctx.role)` (members receive `403 Forbidden`), enforces tight Zod 4 length limits, stores plain data, and invalidates KV cache.
- [ ] **Quoted Data Framing (No Prompt Injection):** Company playbook settings render inside a clearly labeled data-only section as quoted/escaped data, never as instructions to the model, even when input contains instruction-like strings or markdown fences.
- [ ] **Private Caching & Digest-Driven Re-Approval:** `skills/list`, `skills/get`, and skill `resources/read` return `cacheScope: "private"`; updating company playbook settings changes `company-playbook`'s SHA-256 `digest` immediately (with no `version` field) while leaving `monthly-sales-review`'s digest unchanged.
- [ ] **Cross-Tenant & Role Isolation Tests (Vitest in Workers runtime):**
  - Company A and Company B each see only their own `company-playbook` through `skills/list`, `skills/get`, and `resources/read`.
  - Updating Company A's playbook changes Company A's content and digest only; Company B's content and digest remain untouched.
  - Cross-company or unknown skill URIs return not-found with zero leakage.
  - A regular `member` cannot call `update_company_playbook` (`403 Forbidden`), and a removed member loses access on the next call.
- [ ] **Tool vs. Skill Split:** Multi-tool review procedures live in `monthly-sales-review`; per-call rules, limits, and annotations remain in tool descriptions so non-skills clients still behave safely.
- [ ] **Typecheck & Tests:** `npm run typecheck` and `npm test` pass with zero errors.
- [ ] **Live Cross-Client Verification:** Tested live on `https://learn-mcp-step-10.smartydaniazhar234.workers.dev/mcp` as users from two different companies in **Claude** and **ChatGPT** (plus **MCP Inspector** where a client lacks Skills support), confirming approval prompt, skill usage, tenant isolation, and fallback behavior; observed client support status recorded in `NOTES.md`.
- [ ] **Submission Artifacts (Milestone Step 10):** `claude.png` and `chatgpt.png` committed in `step-10-skills-over-mcp/`, `.dev.vars` not committed, Project Defence video link added to `NOTES.md`, personal Reflection completed, tagged `step-10-done` and pushed, and submission form updated.

---

## Infrastructure (Step 10)

- **Cloudflare Account:** `Smartydaniazhar234@gmail.com's Account` (`f0fda7b532abf1a40bd4a370e4cc49bd`)
- **Worker:** `learn-mcp-step-10` (`https://learn-mcp-step-10.smartydaniazhar234.workers.dev/mcp`) — *not yet deployed*
- **D1:** `learn-mcp-step-10-auth` (`a57fcb32-1731-45f1-8ed4-38a46a9dbedc`, binding `AUTH_DB`) — created & auth migrations applied locally and remotely (D1 #7 of 10 on Free plan)
- **KV:** `learn-mcp-step-10-SETTINGS_KV` (`dc1d7537801243098ee9d66996f1f38f`, binding `SETTINGS_KV`) — created
- **Neon branches (to create by hand in Neon Console):** `step-10-shared` and `step-10-enterprise` (branch from `step-09-shared` / `step-09-enterprise` once created, or from `step-08-shared` / `step-08-enterprise` if setting up Step 10 Neon first)
- **Hyperdrive configs (to create after Step 10 Neon branches exist, caching disabled):** `learn-mcp-step-10-shared`, `learn-mcp-step-10-enterprise`

---

## Project Defence

- **Video link:** *(To be added after live verification)*

## Reflection

*(To be filled in by learner after Step 10 is built, deployed, and tested in Claude and ChatGPT:)*
- **What I learned:**
- **What was hard and how I got past it:**
- **What I will learn next on my own:**

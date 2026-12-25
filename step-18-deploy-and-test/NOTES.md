# Step 18 — Deploying and Testing on claude.ai, Claude Desktop and ChatGPT: Brief

Live production `/mcp` URL: `https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp`
Staging `/mcp` URL: `https://learn-mcp-step-18-staging.daniyalazhar.workers.dev/mcp`
Production Worker version ID: `1c9f296e-d29e-404c-b29b-181a9caa4eb2`
Staging Worker version ID (final deploy): `1ec107d1-249b-496c-b87e-dfedcfa41166`

Status: build and deploy done through Phase 4; production cross-client proof is in section 9.6 and remaining gaps are in section 9.5. No commit, tag or push.

## 1. Goal

1. Take Stockroom's sales MCP server live on Cloudflare as `learn-mcp-step-18`.
2. Add staging and production, safe releases with rollback, and CI tests before deploy.
3. Test the same live server in claude.ai, Claude Desktop and ChatGPT, and save proof.

## 2. Exact README submission checklist

Copied word for word from `step-18-deploy-and-test/README.md` (lines 123–137). There are **13 checklist items**.

Submit through your **fork**, following [SUBMITTING.md](../SUBMITTING.md). ⛔ Do not open a pull request to the bootcamp repo.

- [ ] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-18-deploy-and-test/` and pushed to your fork
- [ ] No secrets are committed (`.dev.vars.example` only)
- [ ] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [ ] Tenant isolation: the cross-tenant suite passes against staging before each production release, and no tenant data or settings are shared between environments
- [ ] It works in claude.ai or Claude Desktop
- [ ] It works in ChatGPT (custom MCP server)
- [ ] Project defence recorded (up to five minutes: it works, one tool end to end, one tenant-isolation decision, one change you made; see [SUBMITTING.md](../SUBMITTING.md#10-defend-your-project)) and its link added to this step's NOTES.md
- [ ] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (add more files if you need them, and crop out anything private), showing your production server passing the cross-client test plan in **Claude** and **ChatGPT**
- [ ] NOTES.md starts with this step's live `/mcp` URL
- [ ] **[Reflection](../docs/take-charge-of-your-own-learning.md#after-each-step-reflect):** `NOTES.md` ends with three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own
- [ ] Tagged `step-18-done` and pushed (in GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submitted once through the [form](https://forms.gle/u1m8F7UjDJxk3J9M6), or your response there updated: fork URL, the last step you completed and its live server URL (see [SUBMITTING.md](../SUBMITTING.md#8-submit-your-work))

## 3. What production deploy means here

- **Worker name:** `learn-mcp-step-18`.
- **Cloudflare account:** `daniyalazhar1989@gmail.com` (bootcamp-only account; account ID `1979d8be689653eb6575324b11c966bf`, subdomain `daniyalazhar.workers.dev`).
- **Live production `/mcp` URL:** `https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp`.
- **`BETTER_AUTH_URL` for this Worker:** `https://learn-mcp-step-18.daniyalazhar.workers.dev` (the origin only, with no `/mcp` path). This is what the OAuth issuer, discovery metadata and redirects use.
- **Not the capstone URL:** this is **not** the final capstone URL `learn-mcp.daniyalazhar.workers.dev`; that comes later. Step 18 deploys beside earlier steps so they stay live and separate.
- **Production also means:** staging and production environments, per-environment secrets and bindings, CI tests and evals gating deploys, a release checklist, and a rollback that has been practised. The custom-domain and staging-resource tensions with the brief are listed in section 7.

## 4. Cross-client test plan

Test against the production URL above in all three clients. Use an **admin** test user and company for the admin-only tools, and pick that company at `/select-company` during OAuth sign-in; the token is bound to that company for its lifetime.

**Setup once per environment:** as admin, call `seed_demo_data` so widgets and order lists have data. This is setup, not the write check. If a client shows a stale tool list, remove and re-add the connector once.

**Expected tool list (30 tools, all real names from `step-16-security-hardening/src/server.ts`):**

`list_recent_events`, `seed_demo_data`, `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `create_order`, `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`, `bulk_import_orders`, `get_import_status`, `start_sales_report`, `get_report_status`, `approve_report`, `generate_sales_report`, `open_order_form`, `list_my_companies`, `list_company_members`, `get_company_settings`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `list_audit_log`, `add_policy_document`, `semantic_search`.

The four MCP Apps widget tools are `list_orders` (`OrdersTable`), `get_sales_summary` (`SalesChart`), `generate_sales_report` (`TaskStatus`, requires the Tasks extension), and `open_order_form` (`OrderForm`).

| Check | claude.ai | Claude Desktop | ChatGPT (custom MCP server / Plugins) |
| --- | --- | --- | --- |
| **OAuth sign-in** | **PASS:** Add custom connector URL; OAuth login opens on the `learn-mcp-step-18` origin, sign-in succeeds, `/select-company` lists the test company, `/consent` shows `sales:read` and `sales:write`, and the connector becomes connected. **FAIL:** `redirect_uri`/`invalid_client` error, login loop, wrong origin, missing company picker or consent, or connector stays disconnected. | **PASS:** Same OAuth flow completes after adding the connector in Desktop: login, company picker, consent, connected. **FAIL:** browser flow errors, cannot pick company, or Desktop stays unauthenticated. | **PASS:** Add the custom MCP server in ChatGPT Plugins; OAuth completes with login → company picker → consent, and the server shows connected. **FAIL:** discovery/redirect error, consent never returns, or connection stays unauthenticated. |
| **Tool list loading** | **PASS:** Tool list loads without error and shows all 30 names above, including `get_company_settings`, `update_company_settings`, `list_orders` and `clear_draft`. **FAIL:** load error, auth prompt repeats, or any of the 30 names is missing. | **PASS:** Same 30 names load in Desktop. **FAIL:** load error or missing names. | **PASS:** Same 30 names load in ChatGPT. **FAIL:** load error or missing names. Record any tool a client hides for an extension it does not support. |
| **One read: `get_company_settings`** | **PASS:** Call `get_company_settings` with `{}`; it returns `organizationName`, `settings` (`currency`, `fiscalYearStartMonth`, `salesThreshold`) and `source` in `kv_cache`/`database`/`default`, for the selected company, with no error. **FAIL:** 401/403, wrong company, internal error, or no structured result. | **PASS:** Same result from `get_company_settings`. **FAIL:** same failures. | **PASS:** Same result from `get_company_settings`. **FAIL:** same failures. |
| **One write: `update_company_settings`** | **PASS:** As admin, call `update_company_settings` with `{currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 5000}` (or another valid triple); it returns the updated settings and `cacheCleared: true`; a follow-up `get_company_settings` shows the new values. **FAIL:** 403, validation error, values unchanged, or cache not cleared. | **PASS:** Same update and read-back succeeds. **FAIL:** same failures. | **PASS:** Same update and read-back succeeds. **FAIL:** same failures. |
| **One widget/app tool: `list_orders`** | **PASS:** `list_orders` returns the company's orders and renders the `OrdersTable` widget in the chat, showing rows from the selected company. **FAIL:** tool error, wrong or empty company data, or widget resource fails to load/no UI appears. | **PASS:** Same: `list_orders` returns orders and renders `OrdersTable`. **FAIL:** same failures. | **PASS:** `list_orders` returns its normal text/structured result without error, **and** `OrdersTable` renders if ChatGPT supports MCP Apps. If the widget UI does not render, record “widget UI not supported in ChatGPT” and keep the fallback result; **FAIL** only if the tool errors or returns no usable result. |
| **One destructive confirmation: `clear_draft`** | **PASS:** First call without `confirmationToken` returns `CONFIRMATION REQUIRED` / `requiresConfirmation: true` with a token and does not clear; second call with that token succeeds (`cleared: true`, or “No active draft order to clear” if none); a changed token is refused. **FAIL:** clears before confirmation, accepts a tampered token, or errors. | **PASS:** Same confirmation gate and result. **FAIL:** same failures. | **PASS:** Same confirmation gate and result (this is the two-call fallback; ChatGPT may not show the elicitation form). **FAIL:** same failures. |
| **Reconnect after restart** *(extra check; README does not spell this out)* | **PASS:** Reload claude.ai or close and reopen the client, then call `get_company_settings`; the connector reconnects (or stays connected) and the call succeeds with the 30-tool list. **FAIL:** connector cannot reconnect, OAuth fails on retry, or tools remain unavailable after remove/re-add. | **PASS:** Quit and reopen Claude Desktop, then call `get_company_settings`; it succeeds without a full re-consent. **FAIL:** same failures. | **PASS:** Reload ChatGPT, then call `get_company_settings`; it succeeds without a full re-consent. **FAIL:** same failures. |

**Optional elicitation check:** `remove_member` (admin only, needs a spare test member) is the destructive tool that returns an MCP elicitation form when the client supports it, and the token fallback when it does not. **PASS:** no removal without confirmation; a confirmed removal removes only that member. **FAIL:** removal without confirmation or wrong member removed.

**Evidence for the checklist:** save `claude.png` and `chatgpt.png` in `step-18-deploy-and-test/`, showing the production server passing this plan in Claude and ChatGPT. Crop out private data.

## 5. Resources needed when code starts

**None of these resources are created yet. No code has been copied into `step-18-deploy-and-test/` yet.**

| Resource | Name / binding | Notes | Status |
| --- | --- | --- | --- |
| D1 (auth) | `learn-mcp-step-18-auth`, binding `AUTH_DB` | New database, not step-17's; apply the auth migrations from `migrations/`. | **Not created** |
| KV | New namespace, binding `SETTINGS_KV` | Own namespace, not step-17's; tenant-scoped keys. | **Not created** |
| Queue + DLQ (order imports) | `learn-mcp-step-18-order-imports`, binding `ORDER_IMPORTS`; DLQ `learn-mcp-step-18-order-imports-dlq` | Producer and consumer; `max_batch_size: 10`, `max_retries: 3`; DLQ consumer. | **Not created** |
| Queue + DLQ (events) | `learn-mcp-step-18-events`, binding `EVENT_DELIVERY`; DLQ `learn-mcp-step-18-events-dlq` | Producer and consumer; `max_batch_size: 10`, `max_retries: 3`; DLQ consumer. | **Not created** |
| Durable Object | Binding `USER_STATE`, class `UserState` | SQLite-backed (`new_sqlite_classes` migration tag `v1`); per-user drafts, write rate limit and stale-draft alarm. Configure separate bindings/state per environment. | **Not created** |
| Workflow | `learn-mcp-step-18-sales-report`, binding `SALES_REPORT_WORKFLOW`, class `SalesReportWorkflow` | Durable sales reports, approval wait and status. | **Not created** |
| Hyperdrive (shared) | Config `learn-mcp-step-18-shared` → Neon branch `step-18-shared`, binding `HYPERDRIVE_SHARED` | Query caching **OFF**; connect as least-privilege `stockroom_connector` (NOBYPASSRLS). | **Not created** |
| Hyperdrive (enterprise) | Config `learn-mcp-step-18-enterprise` → Neon branch `step-18-enterprise`, binding `HYPERDRIVE_ENTERPRISE` | Query caching **OFF**; connect as `stockroom_connector`. | **Not created** |
| Neon branches | `step-18-shared` and `step-18-enterprise` in Neon project `daniyal-azhar-stockroom` | Create from the step-17 branches when step 17 is ready, then apply migrations. | **Not created** |
| Fresh secrets | `BETTER_AUTH_SECRET` (fresh, 32+ characters, per environment); fresh owner/connector database secrets for migration scripts only; `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `ANTHROPIC_API_KEY` for CI | Use `wrangler secret put` per environment; local values only in git-ignored `.dev.vars`; commit `.dev.vars.example` only. Never reuse step-17 secrets. `BETTER_AUTH_SECRET` also signs sealed confirmation tokens in step-16 code. | **Not set** |

## 6. What can go wrong in production deploy

| Risk | How we will notice |
| --- | --- |
| **Wrong Cloudflare account** | Run `npx wrangler whoami` before deploying and confirm `daniyalazhar1989@gmail.com` / account ID `1979d8be689653eb6575324b11c966bf`. After deploy, the Cloudflare dashboard should show `learn-mcp-step-18` under that account, and `https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp` should return 401 unauthenticated (not 404 or another Worker's response). `wrangler deployments list` should show the new version. |
| **`BETTER_AUTH_URL` mismatch** | Check the config var is exactly `https://learn-mcp-step-18.daniyalazhar.workers.dev` (no `/mcp`, not step-17 or localhost). Notice it if OAuth discovery metadata shows the wrong issuer/resource, the login page redirects to an old host, sign-in succeeds but `/mcp` returns 401 for wrong audience, or `wrangler tail` logs origin/issuer errors. |
| **OAuth redirect failure** | Client shows `redirect_uri` mismatch, `invalid_client`, or the consent page never returns to the client; browser network tab shows a rejected callback; `wrangler tail` shows 400/403 on OAuth endpoints. Check the URL, `BETTER_AUTH_URL`, allowed browser origins (`https://claude.ai`, `https://chatgpt.com`, the server origin) and dynamic client registration. Remove and re-add stale connectors. |
| **Widget not rendering in one client** | The tool returns data but no widget UI appears, or the screenshot has no widget. Compare the same `list_orders` / `get_sales_summary` call in another client, check the client console/network for the `ui://` resource, and run `wrangler tail` to see whether the resource read succeeded. Confirm `npm run build:widgets` ran before deploy. If the client lacks MCP Apps support, record the client limitation and verify the fallback result. |
| **Secrets missing in production** | Login/OAuth fails with 500, `BETTER_AUTH_SECRET must be configured and at least 32 characters long.`, or `Server misconfiguration: confirmation secret unavailable.` Run `wrangler secret list --env production` and check for the required names; test OAuth and a `clear_draft` confirmation to surface missing secrets. Remember `.dev.vars` is local only and is not deployed. |
| **Hyperdrive pointing to step-17 branches** | Data from step 17 appears in step 18 (orders, settings or audit rows), migrations are missing (`relation ... does not exist`), or `describe_schema` / `list_orders` return unexpected data. Inspect `wrangler hyperdrive get <id>` for each config and match the Neon endpoint to the `step-18-shared` / `step-18-enterprise` branches; also confirm caching is disabled. Use a marker row or settings change in step 18 to prove which branch is live. |

## 7. Honest conflicts with the README

1. **Custom domain vs `workers.dev`.** The README asks for a custom domain (summary, “What you will build”, and Prompt 2). This brief pins production to `https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp`, which is a `workers.dev` URL, not a custom domain. A custom domain needs a domain you own (registration/renewal cost) added to Cloudflare DNS. Without one, the README's custom-domain requirement stays unmet. If a custom domain is added later, update `BETTER_AUTH_URL` and reconnect all three clients.
2. **Separate staging and production resources vs this brief's resource list.** The README wants separate dev, staging and production environments, each with its own secrets, D1, Neon branch and bindings, and its tenant-isolation item checks the cross-tenant suite against staging before production. This brief names one new D1 (`learn-mcp-step-18-auth`) and two Neon branches (`step-18-shared`, `step-18-enterprise`). Meeting the README needs extra staging resources (extra D1, extra Neon branch(es), separate bindings/secrets) beyond this list. Decide this before code starts.
3. **Free-plan limits may block extra resources.** `docs/costs-and-cleanup.md` notes the Workers Free plan allows 10 D1 databases per account and Neon Free allows 10 branches per project; it explicitly counts staging in step 18 as an extra D1. Creating step 18 plus staging may require deleting graded steps' resources, using a second account/project, or upgrading to Workers Paid. None of that should be done by Claude.
4. **Automated evals need Anthropic API credits and CI secrets.** README Prompt 4 runs the step-17 eval script against staging using an Anthropic API key as a CI secret and blocks release if the pass rate drops. That needs a prepaid Anthropic API balance (small cost) plus GitHub Actions secrets; no key or credits are listed in this brief. Without them, the eval gate cannot run and the release is blocked or must be recorded as not done.
5. **Step 17 is a prerequisite and is still being built.** The README lists Step 17 as a prerequisite and Prompt 1 copies step-17 code. Code work cannot start until step 17 is complete. This brief does not touch `step-17-testing-and-observability`.
6. **Widget and Tasks support varies by client.** README Prompt 5 asks for a manual test plan covering every tool and widget in claude.ai, Claude Desktop and ChatGPT. MCP Apps widget rendering and the Tasks extension (`generate_sales_report` / `TaskStatus`) may not be supported in every client; step-15 notes already recorded stale tool lists and no native Events in Claude. If a widget or task UI does not render in a client, we can only verify the tool's fallback result and record the limitation; we must not claim the widget rendered.
7. **Reconnect after restart is an extra check, not in the README.** The brief asks for it; README Prompt 5 only asks for a test plan covering tools and widgets. It is included as an extra check because step-15 notes observed clients holding stale tool lists until the connector was removed and re-added.
8. **Costs and plans.** Per `docs/costs-and-cleanup.md`, Cloudflare Workers, KV, D1, Hyperdrive, Durable Objects (SQLite-backed), Queues and Workflows fit free plans at bootcamp size if old resources are cleaned up. Claude needs a Pro-or-higher plan, evals cost a little Anthropic credit, and a custom domain costs domain registration. No Workers Paid upgrade is needed for this brief unless the free limits are hit.

## 8. Phase 0 audit (2026-12-24, read-only)

Audit only: no code, no copy, no Cloudflare or Neon resources created, no deploy, no commit/tag/push, and `step-17-testing-and-observability` was read for reference only and not modified. This audit supersedes section 5's single-environment resource proposal and updates section 7 item 2 for staging/production naming; the honest conflicts remain.

### 8.1 Wrangler identity

`npx wrangler whoami --json` confirmed:

- Logged in: `true` (OAuth Token)
- Email: `daniyalazhar1989@gmail.com`
- Account ID: `1979d8be689653eb6575324b11c966bf`
- Account name: `Daniyalazhar1989@gmail.com's Account` (the only account returned)

### 8.2 Current Cloudflare resources on this account

- **D1:** 2 used. Free-plan limit is 10, so **8 slots remain**.
  - `learn-mcp-step-16-auth` (`a60ca9b1-2d20-4c81-9f17-f1481fea31df`)
  - `learn-mcp-step-17-auth` (`5a7979ca-64a5-400f-88d6-baff2b1a07d8`)
- **KV:** 2 used.
  - `learn-mcp-step-17-settings` (`a1ca4818ea384382be4c266d2ffca692`)
  - `SETTINGS_KV` (`b48b335573cd496dba612df4a7ea34de`) — unprefixed; owner not identified in this audit
- **Queues:** 8 used.
  - `learn-mcp-step-16-events`
  - `learn-mcp-step-16-events-dlq`
  - `learn-mcp-step-16-order-imports`
  - `learn-mcp-step-16-order-imports-dlq`
  - `learn-mcp-step-17-events`
  - `learn-mcp-step-17-events-dlq`
  - `learn-mcp-step-17-order-imports`
  - `learn-mcp-step-17-order-imports-dlq`
- **Workers:** 2 used.
  - `learn-mcp-step-16`
  - `learn-mcp-step-17`
- **Hyperdrive (extra check for the proposed 4 new configs):** 4 of 10 Free-plan configs used, all caching disabled.
  - `learn-mcp-step-16-enterprise`
  - `learn-mcp-step-16-shared`
  - `learn-mcp-step-17-enterprise`
  - `learn-mcp-step-17-shared`

### 8.3 Exact README requirement lines

Copied verbatim from `step-18-deploy-and-test/README.md`.

**Custom domain**

- L3: Take the server to production on Cloudflare and verify it properly across all target clients: separate environments, a custom domain, secrets per environment, a CI pipeline that runs the step 17 tests and gates each deploy, safe releases with rollbacks, and a cross-client test plan.
- L51: A production deployment of the sales server on a custom domain, staging and production environments, a CI/CD pipeline that tests before it deploys, a release checklist with rollback steps, and a cross-client test plan.
- L62: 1. Environments and custom domains
- L89: Plan a production setup for this server on Cloudflare: separate dev, staging and production environments, custom domain, secrets, separate D1 and Neon databases per environment, and the Durable Object, Queues and Workflow from steps 11 to 13 bound in each environment.

**Staging vs production environments**

- L5: > 🏬 **Stockroom's ask:** Stockroom is going live with paying customers. It needs staging and production, safe releases with a rollback, and proof that everything works in each AI app its customers use.
- L33: - **What it is.** Separate dev, staging and production environments with Wrangler, each with its own secrets, D1, Neon branch and bindings; a CI/CD pipeline that tests and deploys; versioned releases with rollbacks; and a manual test plan for each client.
- L42: - Set up separate dev, staging and production environments with Wrangler
- L51: A production deployment of the sales server on a custom domain, staging and production environments, a CI/CD pipeline that tests before it deploys, a release checklist with rollback steps, and a cross-client test plan.
- L55: - **Environments**: Isolated configs and databases per stage.
- L89: Plan a production setup for this server on Cloudflare: separate dev, staging and production environments, custom domain, secrets, separate D1 and Neon databases per environment, and the Durable Object, Queues and Workflow from steps 11 to 13 bound in each environment.
- L95: Implement the environments in the wrangler config and add npm scripts to deploy each one. Make sure no secret is committed.
- L101: Extend the CI workflow from step 17 so every push runs the tests, merges to main deploy to staging, and a manual approval deploys to production. Before that approval, run the step 17 automated eval script against staging (with the Anthropic API key as a CI secret) and block the release if the pass rate drops.
- L129: - [ ] Tenant isolation: the cross-tenant suite passes against staging before each production release, and no tenant data or settings are shared between environments

**CI deploy**

- L3: Take the server to production on Cloudflare and verify it properly across all target clients: separate environments, a custom domain, secrets per environment, a CI pipeline that runs the step 17 tests and gates each deploy, safe releases with rollbacks, and a cross-client test plan.
- L44: - Run the step 17 tests and automated evals in a CI/CD pipeline that gates every deploy
- L51: A production deployment of the sales server on a custom domain, staging and production environments, a CI/CD pipeline that tests before it deploys, a release checklist with rollback steps, and a cross-client test plan.
- L56: - **CI/CD**: Tests run automatically on every push, and deploys happen only when they pass.
- L64: 3. CI/CD with the step 17 tests
- L101: Extend the CI workflow from step 17 so every push runs the tests, merges to main deploy to staging, and a manual approval deploys to production. Before that approval, run the step 17 automated eval script against staging (with the Anthropic API key as a CI secret) and block the release if the pass rate drops.

**Rollback**

- L3: Take the server to production on Cloudflare and verify it properly across all target clients: separate environments, a custom domain, secrets per environment, a CI pipeline that runs the step 17 tests and gates each deploy, safe releases with rollbacks, and a cross-client test plan.
- L45: - Release safely with versions, gradual rollout and rollbacks
- L51: A production deployment of the sales server on a custom domain, staging and production environments, a CI/CD pipeline that tests before it deploys, a release checklist with rollback steps, and a cross-client test plan.
- L57: - **Rollback**: Returning production to the previous version in one step.
- L65: 4. Releases and rollbacks
- L113: Create a release checklist covering versioning, changelog, gradual rollout, rollback and what to watch in the logs and traces after each release. Then do a practice rollback.

**Cross-client testing**

- L3: Take the server to production on Cloudflare and verify it properly across all target clients: separate environments, a custom domain, secrets per environment, a CI pipeline that runs the step 17 tests and gates each deploy, safe releases with rollbacks, and a cross-client test plan.
- L46: - Run a manual test plan in claude.ai, Claude Desktop and ChatGPT
- L58: - **Cross-client testing**: Same server, different hosts. Verify behavior in each.
- L66: 5. Cross-client manual test plan
- L107: Write a manual test plan as a markdown checklist covering every tool and widget in claude.ai, Claude Desktop and ChatGPT, then walk me through running it.
- L118: - claude.ai and Claude Desktop (primary)
- L119: - ChatGPT (custom MCP server)
- L130: - [ ] It works in claude.ai or Claude Desktop
- L131: - [ ] It works in ChatGPT (custom MCP server)
- L133: - [ ] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (add more files if you need them, and crop out anything private), showing your production server passing the cross-client test plan in **Claude** and **ChatGPT**

### 8.4 Proposed exact resource names

| Resource | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| D1 auth database | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV settings namespace | `learn-mcp-step-18-staging-settings` | `learn-mcp-step-18-settings` |
| Order imports queue | `learn-mcp-step-18-staging-order-imports` | `learn-mcp-step-18-order-imports` |
| Order imports DLQ | `learn-mcp-step-18-staging-order-imports-dlq` | `learn-mcp-step-18-order-imports-dlq` |
| Events queue | `learn-mcp-step-18-staging-events` | `learn-mcp-step-18-events` |
| Events DLQ | `learn-mcp-step-18-staging-events-dlq` | `learn-mcp-step-18-events-dlq` |
| Workflow | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Hyperdrive shared config | `learn-mcp-step-18-staging-shared` | `learn-mcp-step-18-shared` |
| Hyperdrive enterprise config | `learn-mcp-step-18-staging-enterprise` | `learn-mcp-step-18-enterprise` |
| Neon shared branch | `step-18-staging-shared` | `step-18-shared` |
| Neon enterprise branch | `step-18-staging-enterprise` | `step-18-enterprise` |

- All four Hyperdrive configs must have query caching **OFF** and use the least-privilege `stockroom_connector` role.
- Bindings in each Worker/environment: `HYPERDRIVE_SHARED`, `HYPERDRIVE_ENTERPRISE`, `AUTH_DB`, `SETTINGS_KV`, `ORDER_IMPORTS`, `EVENT_DELIVERY`, `SALES_REPORT_WORKFLOW`, `USER_STATE`.
- Durable Object state stays separate per Worker/environment; no Durable Object namespace is shared across staging and production.
- All names are proposals only and **not created**.

### 8.5 Limit risks

- **Cloudflare D1:** 2/10 used, 8 slots remain. The two proposed step-18 databases take usage to 4/10, leaving 6 slots. No D1 limit problem for staging + production.
- **Cloudflare Hyperdrive:** 4/10 used, 6 slots remain. The four proposed configs take usage to 8/10, leaving 2 slots. No limit problem if no other configs are added.
- **Cloudflare Queues:** 8 used; adding 8 makes 16. Workers Free allows 10,000 queues per account, so no queue-count problem.
- **Cloudflare Workers:** 2 used; adding 2 makes 4. Workers Free allows 100 Workers, so no Worker-count problem.
- **Neon branches:** Neon Free allows 10 branches per project. Repo evidence: step-16 uses `step-16-shared` and `step-16-enterprise`; step-17 uses `step-17-shared` and `step-17-enterprise`; step-16 NOTES records both step-16 branches as children of `production`. That is 5 known branches including `production`. Adding the 4 proposed step-18 branches gives 9 known branches, leaving only 1 slot. Any one other existing branch reaches 10/10; if the two `step-15-shared` and `step-15-enterprise` branches still exist (step-15 NOTES references both), the count becomes 11 and **exceeds the Free limit**. Actual Neon branch count was not verified from this machine because no Neon API key or `neonctl` login is configured; confirm in the Neon Console before creating anything.
- **Custom domain:** still unresolved; current planned URLs are `workers.dev`, not a custom domain.
- **Dev environment:** README lines 33/42/89 ask for separate **dev**, staging and production environments. This proposal covers staging and production only; whether dev is local-only (Wrangler/Miniflare) or needs its own resources is still a decision.

### 8.6 Only the learner can do

- **Custom domain DNS:** choose/own a domain, add the zone to Cloudflare, configure DNS and attach the custom domain for staging and production, then update `BETTER_AUTH_URL` and reconnect clients if the domain changes.
- **Cloudflare API token for GitHub Actions:** create a scoped token in the Cloudflare dashboard and add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub Actions secrets. Also add `ANTHROPIC_API_KEY` and ensure prepaid Anthropic API credits exist for the staging eval gate.
- **Neon branches and owner strings:** create `step-18-staging-shared`, `step-18-staging-enterprise`, `step-18-shared` and `step-18-enterprise` in the Neon project, obtain the owner connection strings (migration scripts only), configure the connector role, and delete or archive earlier branches if the project is over the 10-branch limit. Never paste any token or connection string in chat.
- **GitHub release controls:** configure the production environment/manual approval and repository branch protections in GitHub if required.
- **Do not share credentials in chat:** tokens, connection strings, `.dev.vars` contents and secrets stay local or in the relevant dashboard/secret store only.

## 9. Build and deploy results (2026-12-25)

### 9.1 Live environments

| Environment | Worker | `/mcp` URL | Final Worker version ID |
| --- | --- | --- | --- |
| Production | `learn-mcp-step-18` | `https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp` | `1c9f296e-d29e-404c-b29b-181a9caa4eb2` |
| Staging | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.daniyalazhar.workers.dev/mcp` | `1ec107d1-249b-496c-b87e-dfedcfa41166` |

Unauthenticated `POST /mcp` returned HTTP 401 on both URLs (status checked only).

### 9.2 Resources created (all new for step 18, none shared with step 17 or between staging and production)

| Resource | Production | Staging |
| --- | --- | --- |
| D1 auth | `learn-mcp-step-18-auth` (`6d729499-a05c-46aa-9741-22b188501cd8`) | `learn-mcp-step-18-staging-auth` (`bd1e7d92-368d-4c0a-910d-3aeeae19c1e9`) |
| KV settings | `learn-mcp-step-18-settings` (`05a098463050403c96019b52edab907e`) | `learn-mcp-step-18-staging-settings` (`b7c04333c389498299e7eec824501c4a`) |
| Order imports queue / DLQ | `learn-mcp-step-18-order-imports` / `learn-mcp-step-18-order-imports-dlq` | `learn-mcp-step-18-staging-order-imports` / `learn-mcp-step-18-staging-order-imports-dlq` |
| Events queue / DLQ | `learn-mcp-step-18-events` / `learn-mcp-step-18-events-dlq` | `learn-mcp-step-18-staging-events` / `learn-mcp-step-18-staging-events-dlq` |
| Workflow | `learn-mcp-step-18-sales-report` (`SALES_REPORT_WORKFLOW`) | `learn-mcp-step-18-staging-sales-report` (`SALES_REPORT_WORKFLOW`) |
| Durable Object | `UserState`, binding `USER_STATE`, separate environment namespace | `UserState`, binding `USER_STATE`, separate environment namespace |
| Hyperdrive shared | `learn-mcp-step-18-shared` (`7451a068b7de457a85ef23f22feec305`) → `step-18-shared`, caching disabled, `stockroom_connector` | `learn-mcp-step-18-staging-shared` (`6282cc82d4de490fbbac72700688813d`) → `step-18-staging-shared`, caching disabled, `stockroom_connector` |
| Hyperdrive enterprise | `learn-mcp-step-18-enterprise` (`07cf15a23801462590b50f2c72f2c68b`) → `step-18-enterprise`, caching disabled, `stockroom_connector` | `learn-mcp-step-18-staging-enterprise` (`412a9143803342089fb755315c9f3387`) → `step-18-staging-enterprise`, caching disabled, `stockroom_connector` |
| Secrets | `BETTER_AUTH_SECRET` and `STATE_SECRET` uploaded for production only | Fresh `BETTER_AUTH_SECRET` and `STATE_SECRET` uploaded for staging only |

- `BETTER_AUTH_URL`: production `https://learn-mcp-step-18.daniyalazhar.workers.dev`, staging `https://learn-mcp-step-18-staging.daniyalazhar.workers.dev`.
- `compatibility_date`: `2026-12-24`. MCP server display name remains `Daniyal Azhar Stockroom`.
- Applied both D1 auth migrations (`0001_better_auth.sql`, `0002_tenants.sql`) to both databases.
- Applied all 15 Neon migrations (`0001`–`0015`) and the connector role password to all four branches: `step-18-shared`, `step-18-enterprise`, `step-18-staging-shared`, `step-18-staging-enterprise`.
- No `db:seed` was run in staging or production.

### 9.3 Verification

- `npm run typecheck`: exit `0`.
- `npm test`: 9 test files passed; **84 passed, 1 skipped, 0 failed** (85 total).
- Cross-tenant isolation suite (`test/tenancy/isolation.test.ts`): 1 file passed; **31 passed, 1 skipped, 0 failed** (32 total).
- Architecture check (`bash scripts/check-architecture.sh`): exit `0`, `Architecture check passed (5 rules).`

### 9.4 Release and rollback practice (staging only)

- First staging deploy version ID: `6aec68d5-2f84-4410-8616-643ec414f22c`.
- Second staging deploy version ID: `200acf5c-79cb-4432-a4fb-4ccc2e2da3d7`. Unauthenticated `POST /mcp` returned HTTP 401.
- Rolled back on staging only with `npx wrangler rollback 6aec68d5-2f84-4410-8616-643ec414f22c --env staging -y`: success, current version ID `6aec68d5-2f84-4410-8616-643ec414f22c`; unauthenticated `POST /mcp` returned HTTP 401.
- Production was not rolled back.
- Later final staging deploy (after rollback) produced version ID `1ec107d1-249b-496c-b87e-dfedcfa41166`.
- Release checklist saved in `RELEASE.md`.

### 9.5 Honest README conflicts and not-done items

- **Custom domain: NOT done (README conflict).** This account has no domain and is on the Cloudflare free plan, so both environments use `workers.dev` URLs, not a custom domain. The README's custom-domain requirement remains unmet. If a domain is added later, update `BETTER_AUTH_URL` and reconnect clients.
- **Automated eval gate: N/A — no Anthropic API credits.** The CI workflow contains an `eval-gate` step that explicitly states N/A. It was not run, no pass is claimed, and the release did not block on it.
- **Dev environment:** local `wrangler dev` only; no separate dev Cloudflare or Neon resources were created.
- **CI workflow:** `.github/workflows/step-18-ci.yml` was written, but it has not run on GitHub Actions. `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` secrets and the `production` environment approval are not configured/verified here, so CI deploy and approval are not claimed as done.
- **Claude Desktop:** not tested yet. Only claude.ai and ChatGPT were tested against production.
- **Fork sync, project defence video, submission form, commit, tag, push:** not done.

### 9.6 Cross-client production proof (2026-12-25)

Tested against production `https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp` (Worker version `1c9f296e-d29e-404c-b29b-181a9caa4eb2`), using the same production company in both clients.

- **Discarded first attempt:** the first test accidentally used the staging connector (`learn-mcp-step-18-staging`, version `1ec107d1-249b-496c-b87e-dfedcfa41166`). That result was discarded and the production connector was retested from scratch.
- **Claude (production): PASS.** `seed_demo_data` returned 8/9/35; created order `ORD-2026-8197C193`, total `42.00`; pending count `2`; `list_audit_log` showed `create_order` and `seed_demo_data`; secrets check: `NO`.
- **ChatGPT (production): PASS.** `seed_demo_data` returned 0/0/0 for its own company view; created order `ORD-2026-C01A5082`, total `42`; pending count `3` including Claude's order from the same production company; audit shown; secrets check: `NO`.
- **Supporting checks:** `npm test` 84 passed, 1 skipped; cross-tenant suite 31 passed, 1 skipped; architecture check passed; unauthenticated `POST /mcp` returned HTTP 401 on both production and staging; staging rollback practice used version IDs `6aec68d5-2f84-4410-8616-643ec414f22c` and `200acf5c-79cb-4432-a4fb-4ccc2e2da3d7` (see section 9.4).
- **Screenshots:** `claude.png` and `chatgpt.png` saved in the step root and copied to `step-18-deploy-and-test/images/` (private data cropped out).

### 9.7 Reflection

- **Learned:** how to deploy the MCP server to staging and production, test the same production company in two clients, and check that secrets do not leak.
- **Hard:** the first cross-client attempt used the staging connector by mistake; I noticed it, discarded that result, and retested against production with the version ID checked.
- **Next:** I will add the custom domain, configure CI deploy secrets and approval, test Claude Desktop, and finish the defence video and submission.

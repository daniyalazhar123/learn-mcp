# Step 13: Durable Jobs with Cloudflare Workflows

## Live server

- **`/mcp` URL:** https://learn-mcp-step-13.smartyasmat234.workers.dev/mcp
- **Worker Version ID:** `4ead20e6-6213-435a-a64b-d220e599c483`

## Approved brief

Step 12 is tagged `step-12-done`, and its code was copied into this folder per "Copying a step" in AGENTS.md.

## Outcome

A `generate_sales_report` Workflow, defined and bound inside the same Worker that serves `/mcp`, that runs a year-end sales report as durable, named steps: read a year of Neon sales data in pages, compute totals by month, product and customer, save the report, then wait for a manager's approval before publishing. Three MCP tools drive it: `start_sales_report` returns a run ID straight away, `get_report_status` shows the current step (and the finished summary), and `approve_report` sends the approval event the publish step waits on. The model can start a job, check on it and approve it without any job living in the Worker's memory.

## Done when

- Step 12 is tagged `step-12-done`, and its code is copied into `step-13-cloudflare-workflows/` following "Copying a step" (Worker renamed `learn-mcp-step-13`, own queue/Workflow names, own resources, `compatibility_date` set to today in UTC, typecheck and tests pass after `npm install`).
- The Workflow class uses `step.do` for named steps, each one idempotent, with retries explained per step.
- The publish step waits with `step.waitForEvent` and a sensible timeout, and `approve_report` sends that event only for an admin of the run's company.
- Authority is re-checked in the database right before publish: the approver is still an admin and the starter is still a member; otherwise the run ends as refused with a clear reason.
- Every run carries the step 7 tenant envelope as params, and status and approval refuse another company's runs.
- The server works in claude.ai or Claude Desktop and in ChatGPT (custom MCP server), a failed step is shown to retry, and runs can be watched in the Cloudflare dashboard.

## Context

- Stockroom's ask: year-end reports take minutes, wait for a manager's approval before publishing, and must survive crashes while letting the model check on them.
- This extends the sales server from steps 11–12; step 14 later puts the MCP Tasks extension on top of this same Workflow, so plain tools are used now for Claude and ChatGPT support.
- The book's chapters 12–20 do not cover durable execution, so the Learn first lessons and the official Workflows docs (steps, retries, sleep/wait, limits, pricing) are the study base.

## Format

- One self-contained step folder: own `package.json`, `wrangler` config, `tsconfig.json` and lockfile; no imports from other step folders.
- Build follows the README's six Claude Code prompts in order: copy → plan the Workflow → write it → drive it from tools → wait for approval → deploy and test, with the plan shown before code.
- Learner notes and the live `/mcp` URL go in this `NOTES.md`; screenshots are committed as `claude.png` and `chatgpt.png`.

## Constraints

- No solution code committed to the bootcamp repo; the learner writes it with Claude in their fork, and Claude never commits, pushes or deploys.
- Standard MCP and MCP Apps APIs only; Zod 4 schemas wrapped in `z.object` for every tool input and output; correct tool annotations.
- Tenant isolation throughout: envelope in every run, per-company scoping on status and approval; a cross-tenant leak fails the step outright.
- No job state kept in Worker memory; business data stays in Neon through the tenant router with row-level security; steps must be safe to run twice.
- Secrets only via `wrangler secret put` and `.dev.vars` (commit `.dev.vars.example` only); no destructive SQL without asking.
- Respect Workflows limits and pricing (included in the Workers free plan) and confirm before anything costly or irreversible.

## Verification

- **Cloudflare resources:** D1 `9e7abacc-14b1-44d7-b1f9-36b460dc55b2`; KV `14818cb929fc49e2aedc730d0249701e`; Hyperdrive shared `31f1bbd0271e4f018cc9a7d231127b38`, enterprise `b1b9a0aaf1ee4400a0f91b7ff98ef03a` — caching disabled, user `stockroom_connector`.
- **Database and RLS:** migrations `0001`–`0011` applied to both Neon branches; RLS enabled and forced on all 12 business tables; no missing grants.
- **Checks:** `npm run typecheck` PASS; tests `51 passed | 0 failed | 1 skipped`.
- **Seed:** Personal's Company `dba394d4-2027-49dc-b0cf-3f3c9f5478d9` on shared: before `0 customers / 0 products / 0 orders`; after `8 customers / 9 products / 35 orders`.
- **Live Claude:** PASS — `RPT-2025-F3DCEAD8` published with `33 orders`, `520 units`, revenue `19945.50 USD`. The first 2026 report showed zero totals because the seeded orders are from 2025.
- **Live ChatGPT:** PASS — `RPT-2025-D5F46070`: `running` → `waiting_for_approval` → approval → `published`.
- **Status shape:** `get_report_status` returns overall totals; month, product, and customer breakdowns are computed inside the Workflow.

## Pass-or-Fail Checks

- [x] The `/mcp` URL of the deployed `learn-mcp-step-13` server works, and no secrets are committed.
- [x] Tenant isolation: every Workflow run carries the tenant envelope; status and approval tools refuse another company's runs.
- Authority at run time: a test demotes the approver between approval and publish, and the report is not published.
- Works in claude.ai or Claude Desktop, and in ChatGPT, with `claude.png` and `chatgpt.png` showing a report started, checked until it finishes, and approved.
- [x] `NOTES.md` starts with the live `/mcp` URL and ends with the three-line Reflection.
- Tagged `step-13-done` and pushed, then submitted once through the form.

## Reflection

- **Learned:** Cloudflare Workflows keeps a long report job durable in named, retryable steps, waits for a manager's approval event, and computes the month, product, and customer breakdowns inside the Workflow while the status tool returns overall totals.
- **Hard:** Re-checking authority before publish and keeping every run, report, and approval tenant-scoped, including refusing a demoted approver and another company's report.
- **Next:** Build the MCP Tasks extension on top of this same Workflow in Step 14, and test reports against data from the report year so totals are meaningful.

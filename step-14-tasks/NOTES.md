# Step 14 — Long-Running Work with Tasks: Brief

Live `/mcp` URL: https://learn-mcp-step-14.smartyasmat234.workers.dev/mcp

Live Worker Version ID: `ca16eb5c-16ce-40ed-99f1-fb0e9e7f82a9`

## Done when

Building may begin **only after** step 13 is complete (tagged `step-13-done`, pushed) and its code has been copied into `step-14-tasks/` per **Copying a step** in AGENTS.md — step 14 puts the MCP Tasks extension on top of the step 13 Workflow, so nothing here starts before that base exists.

This step is done when:

- `generate_sales_report` is exposed through the MCP Tasks extension: starting it returns a task handle immediately, and the client reads status, progress and the finished report through `tasks/get`.
- Each task ID maps to one Cloudflare Workflow instance from step 13, checked against the caller's company, so any stateless Worker copy can answer for it.
- Progress is reported from Workflow steps; cancelling a task terminates its Workflow run.
- A report covering more than a year of orders moves the task to `input_required` with an elicitation form; the answer returns via `tasks/update`, the Workflow resumes or cancels via `step.waitForEvent`, and the answer is accepted only from the same company and user who started the task, with membership re-checked when it arrives.
- A `TaskStatus` widget shows progress and then the finished report.
- Step 13's `start_sales_report` and `get_report_status` still work as the fallback for clients without Tasks support.
- Tests pass (typecheck, task tests, cross-tenant suite), the server is deployed to the learner's own Cloudflare account, it is verified in Claude and ChatGPT (or support status recorded), and the step is tagged `step-14-done`.

## Outcome

Stockroom's long jobs appear as standard MCP tasks instead of custom status tools: any Tasks-capable host can start a report, watch it move through the task lifecycle (working → input_required → completed/failed/cancelled), confirm a very large report through an elicitation form, and retrieve the result — with the step 13 Workflow as the engine and the plain tools kept for clients that don't support Tasks yet.

## Context

- Bootcamp: **Build and Sell MCP Apps: The CCDV-F Bootcamp Part I**; step 14 of 21; client **Stockroom** (AI-native back-office for small distributors and retailers), learner as its FDE.
- Position in the arc: step 13 added the `generate_sales_report` Workflow with its own start/status tools; step 14 makes Tasks the standard MCP face over that same Workflow — one capability spanning two stack layers.
- Tasks (`io.modelcontextprotocol/tasks`) is a Beta extension heading into the core spec; Claude announced GA support on 2026-11-24 for Pro/Max/Ultra plans with Team/Enterprise still rolling out; ChatGPT support must be checked against the client support matrix, and the fallback tools cover any client without it.
- Multi-tenancy rules carry over: every task, message and event carries the tenant envelope (`orgId`, `userId`, `requestId`); every `tasks/get` and cancel verifies ownership; authority is re-checked at run time before consequential actions — a user removed while a task waits is cancelled, never trusted from the role captured at start.

## Format

- All work happens in a new thread of the bootcamp Claude project, inside `step-14-tasks/`, following the Panaversity AI Method (plan → build → verify → improve in graded rounds → commit by hand).
- Deliverables, all in the step folder: the code (Worker `learn-mcp-step-14` with the Tasks extension over the copied Workflow), this `NOTES.md` (live `/mcp` URL first, three-line reflection last), `claude.png` and `chatgpt.png` screenshots, and the `step-14-done` tag on the final commit.
- READMEs and bootcamp-owned files are never edited; learner notes live only here.

## Constraints

- No step 14 code until step 13 is done and copied; the copy renames everything to step 14 (Worker name, package name, server name, Workflow/queue names), gives the step its own resources, and sets `compatibility_date` to today's date in UTC.
- Claude never commits or pushes; the learner reviews and commits in GitHub Desktop. No pull requests to the bootcamp repo — work stays in the learner's fork.
- Least access for Claude; bootcamp-only Cloudflare, Neon and Stripe (test mode) accounts; no production credentials on the build machine; no secrets committed (`.dev.vars.example` only).
- Standard MCP and MCP Apps APIs only (`@modelcontextprotocol/ext-apps`); no client-specific calls like `window.openai`; keep the standard fallback.
- Stack rules hold: stateless `createMcpHandler` at `/mcp` (never `McpAgent`), MCP SDK v2, Zod 4 schemas for every tool input/output, TypeScript strict with `wrangler types && tsc`, row-level security on every business table through one tenant helper, Hyperdrive with caching off, tools driven from the Workflow — never long work inside a tool call or state in Worker memory.
- Destructive or costly actions confirm through elicitation with a sealed `requestState` bound to company, user, tool, arguments and expiry.

## Pass-or-Fail Checks

1. Deployed to the learner's own Cloudflare account; the live `/mcp` URL works and is the first line of `NOTES.md`.
2. **Tenant isolation:** a task ID from another company is refused by both `tasks/get` and cancel; any cross-tenant leak fails the step outright.
3. **Authority at run time:** a test removes the user while the task waits in `input_required`; the task is cancelled with a clear reason instead of continuing.
4. The >12-month report triggers the `input_required` elicitation; `tasks/update` from the same company and user resumes it, and the answer is otherwise refused.
5. Cancelling a task terminates its Workflow run.
6. Progress shows during the run and the finished report is retrievable via `tasks/get`; the `TaskStatus` widget displays both.
7. `start_sales_report` and `get_report_status` still work; behaviour in Claude and ChatGPT is verified (or NOTES.md records the Tasks support status from the client matrix).
8. Screenshots `claude.png` and `chatgpt.png` show a report task running and finishing (or a support note) in each client.
9. Typecheck, task tests and the cross-tenant suite all pass; no secrets are committed.
10. Tagged `step-14-done`, pushed to the fork, and the submission form response is updated.

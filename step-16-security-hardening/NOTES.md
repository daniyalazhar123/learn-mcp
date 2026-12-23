# Step 16 — Security Hardening for MCP Servers: Brief

Live `/mcp` URL: `https://learn-mcp-step-16.daniyalazhar.workers.dev/mcp`
Worker version ID: `66be54f0-ddf3-4e87-bed3-116fec47b93c`

## Goal

Finish this step with a written threat model and a hardened `learn-mcp-step-16` server that closes each risk it names, proves every fix with a passing test, and still works for real users in Claude and ChatGPT. Stockroom's ask: a large retailer's security team will not connect anything until the server has a threat model and evidence that token misuse, over-powerful tools, unconfirmed destructive actions, injected text, leaked secrets and abuse are handled.

Building may begin **only after** step 15 is complete (tagged `step-15-done`, pushed) and its code has been copied into `step-16-security-hardening/` per **Copying a step** in AGENTS.md.

## What needs to be hardened

- **Tokens:** every request's token is checked for issuer, audience (this server only) and expiry; clear 401 and 403 responses; no user token is ever passed on to another service.
- **Least privilege:** each tool gets only the permissions it needs, scopes per tool are enforced, and the role check in the database backs the scope check.
- **Destructive or irreversible actions:** cancelling an order, deleting a note, an import that replaces data and similar tools ask for approval with elicitation (form mode), and the two-call fallback covers clients without elicitation.
- **Sealed confirmation state:** `requestState` is sealed with an HMAC key held as a Wrangler secret and bound to the company, user, tool name, arguments and a short expiry; a missing, changed, expired or cross-company retry is refused.
- **Input and output handling:** tight Zod 4 input schemas and server-side validation (lengths, ranges, enums, formats); text from the database, CSV imports, events and widgets is treated as data, marked untrusted in tool results and escaped in widgets.
- **Authority at run time:** every queue consumer, Workflow step, task and event handler re-checks the acting user's current membership and role immediately before a consequential action; a removed or demoted user's job stops with a clear reason.
- **Secrets, limits and audit:** no secret in code, logs, errors or tool results; rotation documented; per-user rate limits where missing; an audit log of tool calls (user, tool, time, result, never secrets or full personal data).

## Tools or changes

- Work in the copied `learn-mcp-step-16` Worker with its own resources, its own Neon branch `step-16` (from the step 15 branch), own D1, KV, Hyperdrive, queue, Workflow, Durable Object and task names, and `compatibility_date` set to today in UTC.
- Use MCP SDK v2 `requireScopes` for per-tool scope checks where it fits, and `createRequestStateCodec` for sealing, expiry and constant-time verification of confirmation state; document what the SDK checks and what the server still checks itself.
- Add `SECURITY.md` in the step folder: assets, attackers, entry points, ranked risks, each fix and the test that proves it.
- Keep the stack rules: stateless `createMcpHandler` at `/mcp`, standard MCP and MCP Apps APIs, Zod 4 schemas wrapped in `z.object`, row-level security through the tenant helper, Hyperdrive caching off, no long work in a tool call or state in Worker memory.
- No solution code committed to the bootcamp repo; the learner writes it with Claude in their fork, and Claude never commits, pushes or deploys.

## Impact on tenant isolation

- Confirmation state is bound to the caller's company and user, so a confirmation replayed by another company or user is refused; the retry checks membership again.
- Background work carries the step 7 tenant envelope (`orgId`, `userId`, `requestId`), and authority is re-checked in the database before each consequential action.
- Cross-tenant attacks covered in `SECURITY.md` and tests: guessed IDs, injected company names in outsider-written text, shared caches (caller-dependent results return `cacheScope: "private"`) and stale authority in background work after a removal or demotion.
- Every business row keeps `org_id` and row-level security; tools never take a company or user ID as input.

## Tests

- Token for another audience is refused; wrong issuer, expired token and token passthrough are covered.
- One user never reaches another's data; cross-tenant suite passes; guessed IDs are refused.
- Changed, expired or cross-company confirmation state is refused; destructive and irreversible tools confirm through elicitation with the two-call fallback.
- Oversized or malformed input is rejected; outsider-written text containing an injected instruction cannot cause a write.
- Removal and demotion mid-run in a queue consumer, Workflow, task and event handler stop the action with a clear reason.
- Secrets never appear in logs, errors or tool results.
- Typecheck and the full test suite pass; no secrets are committed (`.dev.vars.example` only).

## Pass-or-Fail Checks

1. Deployed to the learner's own Cloudflare account; the live `/mcp` URL works and is the first line of `NOTES.md`.
2. `SECURITY.md` has the threat model, each fix and the test that proves it, and the tests pass.
3. **Tenant isolation:** cross-tenant attacks (guessed IDs, injected company names, shared caches) and stale authority in background work each have a passing test; any cross-tenant leak fails the step outright.
4. Every destructive or irreversible tool asks for confirmation through elicitation (with the two-call fallback), and tests show changed, expired and cross-company confirmations are refused.
5. Tokens are checked for issuer, audience and expiry; another audience is refused; no user token is passed on.
6. Input validation and prompt-injection tests pass, including an injected instruction in outsider-written text not causing a write.
7. No secrets are committed or shown in logs or tool results; rate limits and the audit log are in place.
8. Works in claude.ai or Claude Desktop and in ChatGPT (custom MCP server).
9. Screenshots `claude.png` and `chatgpt.png` are committed in this step's folder, showing a refused request (wrong token or another user's data), the injection test passing and the server still working, with private data cropped out.
10. `NOTES.md` starts with the live `/mcp` URL and ends with the three-line Reflection (learned, hard and how you got past it, next).
11. Tagged `step-16-done`, pushed to the fork, and the submission form response is updated.

## Live Claude and ChatGPT Test Plan

- **Claude (claude.ai or Claude Desktop):** connect the deployed `learn-mcp-step-16` server; confirm normal tools still work; trigger a destructive tool and approve it through the elicitation form; attempt a request with a wrong token or another user's data and confirm it is refused; exercise a record with injected text and confirm no write happens.
- **ChatGPT (custom MCP server):** connect the same server; confirm the same normal tools work; run the destructive tool and observe the two-call fallback where elicitation is unavailable; repeat the refused-request and injection checks; record the result even if a client lacks a feature.
- Capture evidence in the step folder as `claude.png` and `chatgpt.png`: a refused request (wrong token or another user's data) and the injection test passing, plus the server still working; crop out anything private.

## Context

- Bootcamp: **Build and Sell MCP Apps: The CCDV-F Bootcamp Part I**; step 16 of 21; client **Stockroom** (AI-native back-office for small distributors and retailers), learner as its FDE.
- Account: Cloudflare work uses the bootcamp-only account `daniyalazhar1989@gmail.com` (account ID `1979d8be689653eb6575324b11c966bf`, subdomain `daniyalazhar.workers.dev`). Neon project `daniyal-azhar-stockroom`, with branches `step-16-shared` and `step-16-enterprise` (both children of `production`).
- Prerequisites: [Step 15](../step-15-events/) complete and copied; study the book lessons 17.7, 17.8, 18.6, 18.7, 18.4, 20.5, 20.7, F8 (optional 19.10) and the MCP security, authorization, elicitation and MRTR docs before building.
- Build follows the README's Claude Code prompts in order: copy → plan and write the threat model → tokens and permissions → elicitation confirmations → validation, authority and injection → secrets, limits and audit → prove and deploy.
- Learner notes and the live `/mcp` URL go in this `NOTES.md`; screenshots are committed as `claude.png` and `chatgpt.png`.

## Format

- One self-contained step folder: own `package.json`, `wrangler` config, `tsconfig.json` and lockfile; no imports from other step folders; never edit READMEs or bootcamp-owned files.
- All work happens in a new thread of the bootcamp Claude project, inside `step-16-security-hardening/`, following the Panaversity AI Method (plan → build → verify → improve in graded rounds → commit by hand).
- Secrets only via `wrangler secret put` and `.dev.vars` (commit `.dev.vars.example` only); no destructive SQL without asking; respect Cloudflare and Neon costs and cleanup guidance.
- Standard MCP and MCP Apps APIs only; Claude never commits or pushes; the learner reviews and commits in GitHub Desktop, and no pull requests go to the bootcamp repo.

## Constraints

- HMAC key for sealed confirmation state is a Wrangler secret, never in code, tests or logs; the codec binds only what the bind function puts in, so bind company, user, tool, arguments and expiry explicitly.
- Forms never ask for passwords, tokens or payment details in elicitation form mode; sensitive payment uses URL mode.
- The audit log stores user, tool, time and result only, never secrets or full personal data.
- Tenant isolation throughout: envelope in every background job, per-company scoping on every tool and resource, a cross-tenant leak fails the step outright.
- No job state kept in Worker memory; business data stays in Neon through the tenant router with row-level security; queue consumers stay idempotent with a dead-letter queue.

## Live proof

- **Claude:** order `ORD-2026-EC61240E` total `42.00`; audit shows `create_order` and `seed_demo_data`; secrets shown: NO; untrusted warning: YES; **PASS**.
- **ChatGPT:** seeded 8 customers / 9 products / 35 orders; order `ORD-2026-4974418E` total `42`; audit shows `seed_demo_data` and `create_order`; secrets shown: NO; untrusted warning: YES; **PASS**.
- **Tests:** 77 passed, 1 skipped.
- **Unauthenticated POST `/mcp`:** returned 401.
- **Screenshots:** `claude.png` and `chatgpt.png` saved in the step root and in `images/`.

## Reflection

- What I learned: how to check tokens, scopes and destructive actions on the server side, and how to keep company data private with row-level security and an audit log.
- What was hard: adding confirmation so that no confirmation means no deletion in both the elicitation path and the two-call fallback path.
- What I will learn next: how to write automated evals and observability for this MCP server in Step 17.

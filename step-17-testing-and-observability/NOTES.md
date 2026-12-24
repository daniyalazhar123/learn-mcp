Live `/mcp` URL: `https://learn-mcp-step-17.daniyalazhar.workers.dev/mcp`
Worker version ID: `f3ad9269-d828-415f-8bfe-e23fd43bfe68`

# Step 17 — Testing, Evals and Observability: Notes

## What is in this step

- A test suite that runs in the Workers runtime with Vitest and Cloudflare's Vitest plugin: unit, integration, security, Durable Objects, events, tasks, observability, skills, tenant helpers and the cross-tenant isolation suite (`test/tenancy/isolation.test.ts`).
- `ARCHITECTURE.md` with the server's boundaries and `scripts/check-architecture.sh` to enforce them.
- Structured logging and tracing for tool calls, with secrets and customer data kept out of logs, described in `OBSERVABILITY.md` and `SECURITY.md`.
- `evals/prompts.json` with 30 prompts covering all 30 registered tools, `evals/results.md` with the manual results, and `scripts/evals.mjs` as the automated harness.
- A CI workflow at `.github/workflows/step-17-ci.yml` that runs the tests and the architecture check.

## Tests

Local run of `npm test`: **84 passed, 1 skipped**.

CI run on GitHub Actions (`step-17-ci`, run 1): **Success, 46s**, 9 test files, 84 passed, 1 skipped; cross-tenant report 31 passed, 1 skipped.

The suite keeps the cross-tenant checks from earlier steps (tenant-scoped reads and writes, guessed IDs, confirmation replay and stale authority) and adds tests for logging/tracing and the new boundaries.

## Architecture check

`scripts/check-architecture.sh` checks 5 rules from `ARCHITECTURE.md`. Deliberate violation: a temporary file `src/tools/probe.ts` containing `import { Client } from "pg";` (created only for this proof, then removed). Output:

```text
ARCHITECTURE FAIL [R1-pg-import-only-in-tenant-module] src/tools/probe.ts:1: import { Client } from "pg";
Architecture check failed with 1 violation(s).
```

After reverting the file, the check passed:

```text
Architecture check passed (5 rules).
```

## Evals summary

- Manual eval completed against the deployed `learn-mcp-step-17` server: tool choice **Claude 30/30**, **ChatGPT 30/30**.
- Automated run: **N/A — no Anthropic API credits**. The harness exists but was not run, and no automated results were faked.
- Claude and ChatGPT were in separate companies, each seeded 8 customers / 9 products / 35 orders.
- Full per-prompt results are in `evals/results.md`.

Honest notes from the manual pass:

- Q13 `get_import_status` and Q14 `get_report_status` used test IDs `imp_test_17` and `rpt_test_17`, correct tool chosen, error result expected.
- Q20 `clear_draft` first Claude attempt returned a 403 confirmation error, retest passed: draft 1 item, confirmation required YES, cleared, draft after 0.
- Q23 `approve_report` correct tool, report still queued so not approved, both clients.
- Q24 `generate_sales_report` correct tool, both clients lack MCP Tasks extension capability, server refused with `start_sales_report` fallback message.
- Q30 `remove_member` correct tool, nothing removed because dana@example.com invitation is pending, not yet a member.

## Observability

Tool calls emit structured JSON logs (tool name, org ID, user ID, duration, outcome and error type) without tokens, passwords, connection strings or customer PII. Workers Logs and traces are enabled on the deployed Worker; `OBSERVABILITY.md` says where to look when something breaks.

## Screenshots

Present in this step folder:

- `claude.png`
- `chatgpt.png`
- `images/claude.png`
- `images/chatgpt.png`
- `images/ci.png`
- `images/ci-tests.png`
- `images/trace.png`

`images/trace.png` shows a POST to `learn-mcp-step-17` `/mcp` taking 2.05s with D1 spans, a kv get of 100ms and `neon.tenant_transaction` of 996ms, with no secrets visible.

## Not done yet

- Fork sync is not done.
- No defence video is recorded for this step.
- The submission form has not been submitted.

## Reflection

- What I learned: how to test an MCP server in the Workers runtime, check architecture boundaries automatically, and run evals to see whether the model picks the right tool.
- What was hard and how I got past it: the confirmation error on `clear_draft` and the missing Tasks support in both clients were confusing until I retested and read the server's fallback message.
- What I will learn next on my own: how to deploy and test the server across clients in Step 18 and how to add CI checks that catch regressions early.

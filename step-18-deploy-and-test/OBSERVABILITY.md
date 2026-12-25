# Observability: Where to Look When Something Breaks

The Step 18 Workers (`learn-mcp-step-18` production and `learn-mcp-step-18-staging` staging) write structured JSON logs and traces to Cloudflare Workers Observability. Logs and traces are enabled in `wrangler.jsonc` under `observability` (100% sampling, logs persisted, invocation logs on, traces persisted).

## 1. Find the failed tool call in Workers Logs

1. Open the Cloudflare dashboard → **Workers & Pages** → `learn-mcp-step-18` → **Logs** (Workers Logs).
2. Filter for tool calls: `event = "tool_call"`. Each line is one JSON object with:
   - `timestamp`, `request_id`, `tool_name`, `org_id`, `user_id`, `duration_ms`, `success`, `error_type`.
   - `success: false` with `error_type` such as `forbidden`, `rate_limit`, `confirmation_required`, `not_found`, `validation`, `tool_error`, or an exception name.
3. Search by `request_id` to see every line from the same request (including the `mcp_request` line emitted before the MCP handler runs).
4. Search by `org_id` and `user_id` to see one company's or one user's calls. These are identifiers only; never search for or paste tokens, passwords, or customer data.
5. To follow one call live from a terminal: `npx wrangler tail learn-mcp-step-18 --format json` while you reproduce the issue from Claude or ChatGPT.

Example filters:
- `event = "tool_call" AND success = false`
- `event = "tool_call" AND tool_name = "create_order"`
- `event = "tool_call" AND org_id = "<company-id>" AND request_id = "<request-id>"`

## 2. Follow the trace

1. In the dashboard open **Workers & Pages** → `learn-mcp-step-18` → **Traces** (or Observability → Traces) and search by `request_id` or time window.
2. Look for these custom spans:
   - `neon.tenant_transaction` — a tenant-scoped Postgres transaction through `forTenant` (all business SQL).
   - `queue.events.send` — publishing an outbox event to the Events queue.
   - `queue.<queue-name>.process` — a queue consumer batch message (imports, events, DLQs).
   - `workflow.sales_report.create` — starting the sales-report Workflow.
   - `workflow.step.<step-name>` — each Workflow `step.do` (for example `read-year-sales`, `compute-totals`, `save-report`).
3. If a tool call is slow or fails after `forTenant`, the database span shows whether the time was spent in Postgres; if a background import or report fails, follow the queue/Workflow spans and the `queue_message_error` / `event_delivery_refused` log lines.

## 3. Check metrics and health

- **Workers metrics** (dashboard → `learn-mcp-step-18` → Metrics): requests, errors (5xx), CPU time, and duration. Spikes in errors after a deploy usually point to a schema, secret, binding or description change.
- **Bindings check**: confirm each environment's own resources are bound, not another environment's or another step's: production uses `learn-mcp-step-18-auth` D1, `learn-mcp-step-18-settings` KV, `learn-mcp-step-18-*` queues and Hyperdrive configs (`learn-mcp-step-18-shared` / `learn-mcp-step-18-enterprise`, caching disabled), Durable Object (`USER_STATE`) and Workflow (`learn-mcp-step-18-sales-report`); staging uses the matching `learn-mcp-step-18-staging-*` resources, including `learn-mcp-step-18-staging-sales-report`.
- **Auth failures**: a `401` before any `tool_call` log usually means a missing/expired token, wrong audience, or wrong `/mcp` URL. A `403` after the `mcp_request` log means membership/role or scope refusal.

## 4. Reproduce and verify locally

- `npm test` runs the Workers-runtime tests (unit, integration over `/mcp`, cross-tenant isolation, security, events, tasks, workflow, observability).
- `bash scripts/check-architecture.sh` checks the boundaries in `ARCHITECTURE.md`.
- `npm run evals` (needs `ANTHROPIC_API_KEY` and `MCP_ACCESS_TOKEN`; not run in CI) checks tool choice and read-only prompts; the manual eval pass from step 17 lives in `../step-17-testing-and-observability/evals/results.md`.

## 5. What is never logged

Tokens, passwords, connection strings, `BETTER_AUTH_SECRET`, `STATE_SECRET`, Stripe or API keys, full personal data or customer PII, full CSV contents, full request/response bodies, and raw SQL parameters containing sensitive values. Tool-call logs contain only the fields listed above; tool results and errors returned to clients never echo secrets.

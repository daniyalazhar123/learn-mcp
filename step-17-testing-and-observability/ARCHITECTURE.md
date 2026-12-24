# Server Architecture Boundaries (Step 17)

This file records the boundaries of the Stockroom MCP server that every change must stay inside. `scripts/check-architecture.sh` enforces the rules a source search can check, and CI runs the check on every push. An agent may propose a change to a rule, but never change a rule and the code it governs in one commit.

## Modules and responsibilities

- **HTTP, OAuth and transport (`src/index.ts`)** — the only module that handles HTTP routes, Better Auth, OAuth token verification, `/mcp` routing, queue consumers and the Workflow entry point. It resolves the `TenantContext` once per request from the verified token plus a live D1 membership lookup, then hands a fresh `McpServer` a read-only `TenantContext`.
- **MCP surface (`src/server.ts`)** — registers tools, resources and prompts and owns the tenant module: `TenantContext`, `tenantKey`, `tenantObjectName`, `createTenantEnvelope`, `resolveTenantHyperdrive`, `forTenant`. All business-data SQL runs through `forTenant`, which opens a transaction, sets `app.tenant_id` locally, commits or rolls back, and closes the client.
- **Events (`src/events.ts`)** — event payload schemas, the transactional outbox helpers, the event principal (`org:<orgId>:user:<userId>`) and the webhook subscription store keyed by company-scoped KV keys.
- **Per-user state (`src/user-state.ts`)** — the `UserState` Durable Object (draft orders, rate limits, event subscriptions). It is addressed only through `tenantObjectName`.
- **Durable tasks (`src/task-store.ts`)** — task state helpers; database work goes through the injected `forTenant` runner, never the driver.
- **Skills (`src/skills/`)** — versioned skill content and company playbook helpers; no database driver and no HTTP.
- **Widgets (`src/widgets/generated.ts`)** — bundled React UI assets; no database access.
- **Observability (`src/observability.ts`)** — structured tool-call logging, spans and Workflow step tracing. Logs identifiers and outcomes only.

## Rules

1. **Database driver boundary.** Only `src/server.ts` may import `pg`. Tools, resources, prompts, widgets and other modules must go through the tenant helpers and `forTenant`.
2. **Tenant transaction boundary.** Only the tenant gateway in `src/server.ts` may run `BEGIN`, `COMMIT`, `ROLLBACK` or `set_config('app.tenant_id', ...)`. No other source file opens a transaction or sets the tenant.
3. **Tenant key and object name boundary.** The tenant prefix `org:${...}` may be built only by `tenantKey` / `tenantObjectName` in `src/server.ts` and by the event principal and webhook index helpers in `src/events.ts`. No other source file builds a company-scoped KV key or Durable Object name.
4. **Tool input boundary.** No tool input schema may declare `orgId`, `userId`, `org_id` or `user_id` fields; the company and user come only from the verified token.
5. **Secret boundary.** Only `src/index.ts` and `src/server.ts` may read `BETTER_AUTH_SECRET`, `STATE_SECRET`, the owner database URLs or `CONNECTOR_ROLE_PASSWORD` from the Worker environment. No source file hardcodes a secret value.

## What the automated check cannot catch

`scripts/check-architecture.sh` searches source text. It cannot prove that a tool actually scopes its SQL to the tenant at run time, that a background handler re-checks membership and role before a consequential action, that logs contain no customer data, or that a new module does not bypass `forTenant` through a helper that does not import `pg`. Those are covered by the cross-tenant test suite, the security tests, the observability tests and review. It also does not scan generated bundles, lockfiles, tests or scripts.

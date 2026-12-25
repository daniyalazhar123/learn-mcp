# Release Checklist (Step 18)

This checklist covers versioning, changelog, gradual rollout, rollback and what to watch in the logs and traces after each release of the Stockroom sales MCP server.

## Environments

- **Production:** `learn-mcp-step-18` at `https://learn-mcp-step-18.daniyalazhar.workers.dev/mcp`
- **Staging:** `learn-mcp-step-18-staging` at `https://learn-mcp-step-18-staging.daniyalazhar.workers.dev/mcp`
- **Dev:** local `wrangler dev` only. It has no separate Cloudflare or Neon resources.
- No resources, D1 databases, KV namespaces, queues, Workflows, Durable Objects, Hyperdrive configs, Neon branches or secrets are shared between staging and production or with earlier steps.

## 1. Versioning

- Use semantic versions for the server: `MAJOR.MINOR.PATCH` (for example `0.1.0` for this first production release).
- MAJOR: a breaking change to a tool name, input schema, output shape, OAuth scope or data schema that connected clients must handle.
- MINOR: a new tool, widget, skill or backward-compatible capability.
- PATCH: bug fixes, wording, logging and performance changes with no client-visible contract change.
- Each deploy gets a Cloudflare Worker version ID. Record the staging version ID, the rollback target and the production version ID in this step's `NOTES.md`.
- Tag the release commit in GitHub Desktop, for example `step-18-done` for this step, and keep tags on the commit that was actually deployed.

## 2. Changelog

Keep a short changelog in the step notes or release commit message with these sections:

- **Added:** new tools, resources, prompts, widgets, skills or tests.
- **Changed:** tool descriptions, schemas, configuration, dependencies, environment resources.
- **Fixed:** bugs and regressions.
- **Security:** threat-model, auth, scope, confirmation or secret changes.
- **Database:** D1 or Neon migrations applied, with the migration numbers.
- **Known limitations:** for example no custom domain, no automated eval pass (N/A without Anthropic credits), or a client extension that is not supported yet.

## 3. Before release

1. Run `npm run typecheck` and confirm it exits 0.
2. Run `npm test` and record the exact pass, skip and fail counts.
3. Run the cross-tenant suite against the environment being released: `node node_modules/vitest/vitest.mjs run test/tenancy/isolation.test.ts`.
4. Run `bash scripts/check-architecture.sh` and confirm it passes.
5. Confirm the Cloudflare account with `npx wrangler whoami` is the bootcamp-only account.
6. Confirm each environment points at its own D1, KV, queues, Workflow, Durable Object, Hyperdrive configs (caching disabled, user `stockroom_connector`) and Neon branches.
7. Confirm `.dev.vars` is git-ignored and no secrets are staged.
8. Run the cross-tenant suite against staging before each production release, and confirm no tenant data or settings are shared between environments.
9. Note that the automated eval gate is **N/A - no Anthropic API credits**. Do not claim it passed and do not block on it.

## 4. Gradual rollout

1. Deploy to staging first (`npm run deploy:staging`) and record its Worker version ID.
2. Run the smoke checks on staging: unauthenticated `POST /mcp` returns 401, OAuth sign-in works, the 30-tool list loads, one read, one write, one widget tool and one destructive confirmation work.
3. In CI, merges to `main` deploy staging only after the test job passes. Production deploys only by manual `workflow_dispatch` with the `production` environment approval, and only when `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are configured as GitHub Actions secrets.
4. For a risky change, deploy a new version, watch it briefly, then either promote the same version or roll back. Cloudflare Workers keeps past versions so rollback is one command.
5. Deploy to production (`npm run deploy`) and record the new Worker version ID.
6. Verify production: unauthenticated `POST /mcp` returns 401, then run the cross-client checks in `../step-18-deploy-and-test/README.md` or the brief's manual test plan.

## 5. Rollback

Use rollback when a release causes 401/403 loops, tool errors, missing tools, widget failures, data errors or elevated 5xx rates.

1. List versions and deployments for the affected environment, for example:
   - `npx wrangler deployments list --env staging`
   - `npx wrangler deployments list`
2. Roll back to the last known-good Worker version:
   - Staging: `npx wrangler rollback <previous-version-id> --env staging`
   - Production: `npx wrangler rollback <previous-version-id>`
3. Confirm the active version and deployment with `npx wrangler deployments list` for that environment.
4. Smoke-test the rolled-back environment: unauthenticated `POST /mcp` must return 401, and one authenticated read tool must succeed.
5. Database migrations are forward-only in this server. Do not run destructive SQL or delete migration rows during rollback; repair forward with a new migration if needed.
6. Record what happened, the bad version ID, the restored version ID and the result in the release notes.

Rollback is practised on staging only, never on production. See `NOTES.md` for the exact staging version IDs and result.

## 6. What to watch after a release

Open the Cloudflare dashboard and select the right Worker (`learn-mcp-step-18` for production, `learn-mcp-step-18-staging` for staging):

- **Workers Logs → `event = "tool_call"`:** watch `success = false`, `error_type` (`forbidden`, `rate_limit`, `confirmation_required`, `not_found`, `validation`, `tool_error`), and the `mcp_request` line for 401/403 spikes.
- **Workers Logs → `queue_message_error` and `event_delivery_refused`:** watch queue consumer failures, DLQ delivery and refused background work after a removal or demotion.
- **Traces:** search by `request_id` and check `neon.tenant_transaction`, `queue.<queue-name>.process`, `workflow.sales_report.create` and `workflow.step.<step-name>` spans for slow or failing steps.
- **Metrics:** requests, 5xx errors, CPU time and duration. Spikes right after a deploy usually point to a binding, secret, schema or tool-description change.
- **Bindings:** verify the environment still uses its own D1, KV, queues, Workflow, Durable Object and Hyperdrive configs, and that Hyperdrive caching stays disabled.
- **Auth:** a 401 before any `tool_call` log usually means a missing/expired token, wrong audience or wrong `/mcp` URL; a 403 after `mcp_request` means membership, role or scope refusal.
- **Secrets:** confirm `BETTER_AUTH_SECRET` and `STATE_SECRET` are present for the environment with `wrangler secret list` (names only, never values).

Never log or paste tokens, passwords, connection strings, secrets or customer PII.

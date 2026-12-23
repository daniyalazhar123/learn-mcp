# Step 16 Security Hardening (Stockroom MCP)

## Assets
- Tenant business data in Neon (customers/orders/policy docs/reports/events/audit log), scoped by `org_id` + RLS.
- Auth/session/OAuth data in D1 (Better Auth), access tokens carrying `org_id`.
- Cloudflare bindings/secrets: `BETTER_AUTH_SECRET`, Hyperdrive configs (stockroom_connector), D1/KV/Queues/Workflow/DO.
- MCP tool surface (read/write/destructive/admin) and background handlers (queue, workflow, events).

## Attackers / entry points
- Unauthenticated internet caller to `/mcp` or OAuth endpoints.
- Authenticated but malicious/compromised tenant user (or removed/demoted user with stale token).
- Cross-tenant user guessing IDs or replaying confirmations.
- Prompt-injection content inside policy docs / imported data returned by tools.
- Mis-scoped client token (read-only) attempting writes.

## Threat model (ranked) and fixes

| Risk | What stops it in this server | Test / proof |
|---|---|---|
| 1. Cross-tenant data leak | Tenant resolved once per request from verified token + live D1 membership (`resolveTenantContext`); company comes only from token (never tool input). Neon RLS enabled+forced on business tables; `SET LOCAL app.tenant_id` per transaction (`forTenant`). Tenant-named keys/objects via `tenantKey`/`tenantObjectName`. | Existing `test/tenancy/isolation.test.ts` cross-tenant suite (PASS). RLS verified on both branches (14/15 tables RLS enabled+forced; `stockroom_connector` rolbypassrls=false). |
| 2. Token theft/replay for wrong server | `/mcp` rejects tokens whose `aud` does not include this server's exact resource URL (`${origin}/mcp`) with 401. Issuer/expiry/signature enforced by Better Auth `requireMcpAuth` resource check; no token passthrough to other services. | `test/security.test.ts` “rejects a token whose audience is for another server”. Unauthenticated POST /mcp returns 401 (deploy check). |
| 3. Over-privileged / destructive misuse | Per-tool scope gate on all 30 tools: read tools require `sales:read`, write/destructive tools require `sales:write` (clear 403). Admin-only checks remain (role rechecked). `remove_member` asks for confirmation through MCP multi-round-trip form elicitation (`inputRequired` + `inputRequired.elicit`, bound with a sealed `requestState`) when the client declares elicitation, and falls back to a two-call HMAC-sealed confirmation token bound to org+user+tool+member+expiry. `clear_draft` (destructive) requires a sealed two-call confirmation token bound to org+user+tool+expiry. Both refuse missing, changed, expired or cross-user confirmation; `remove_member` re-checks admin before deleting. | `test/security.test.ts`: read-only scope cannot call `create_order`/`seed_demo_data`/`remove_member`; two-call preview deletes nothing, bad token and changed member refused, valid token deletes; form elicitation returns `input_required`, decline deletes nothing, tampered `requestState` refused, `confirm=true` deletes; `clear_draft` preview/bad-token delete nothing and valid token clears. |
| 4. Prompt injection via policy/document data | `semantic_search` labels results as UNTRUSTED company data, includes a warning in text and structured content (`untrustedData: true`), and instructs the model not to follow instructions in passages. Tools treat DB/import content as data (no execution). | `test/security.test.ts` verifies semantic_search output carries the untrusted warning and flag. |
| 5. Secret leakage | Secrets only in Wrangler secrets / `.dev.vars` (git-ignored); `.dev.vars.example` has placeholders only. No secrets/tokens/connection strings logged; audit log stores actor/tool/action/outcome/target summary/request id only. | Code review: `.gitignore` covers `.dev.vars`; logs carry tenant ids/request ids only; audit rows contain no secrets. |
| 6. Stale authority in background work | Queue/workflow/task handlers carry tenant envelope and re-resolve membership/role from D1 before consequential actions (existing step 12-15 guards kept). | Existing isolation tests cover demotion/removal effects on next request; workflow/queue authority checks remain in code (see `resolveTenantContext` use in handlers). |

## Notes / residual risks
- Confirmation state is HMAC-SHA256 sealed and bound to org, user, tool, member and a 10-minute expiry; the token is carried as `requestState` for the elicitation path and as `confirmationToken` for the two-call fallback, verified with a constant-time compare.
- Rate limiting remains per-user write limit (20/min) in Durable Object. Audit rows are written for every write/destructive action: `seed_demo_data`, `create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `bulk_import_orders`, `start_sales_report`, `approve_report`, `generate_sales_report`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document` (including refused/cancelled `remove_member` outcomes).
- Rotate secrets: `wrangler secret put BETTER_AUTH_SECRET` (and update local .dev.vars), rotate Neon/Hyperdrive connector password via migration env + `wrangler hyperdrive update`, redeploy.

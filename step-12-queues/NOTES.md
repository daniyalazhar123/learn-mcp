# Step 12 Notes — Background Work with Queues

Live `/mcp` URL: https://learn-mcp-step-12.smartyasmat234.workers.dev/mcp
Deployed Version ID: 94025145-0792-445a-b2d7-e4ac7705b086

> **Account note:** From Step 12 onward this project uses a new Cloudflare and Neon account (`smartyasmat234@gmail.com`) because the previous account reached its free-plan limits (Neon branches 10/10, Hyperdrive configs 10/10). The repo is the same single project; Steps 01–11 remain live on the previous subdomain, Step 12 onward on `smartyasmat234.workers.dev`.

## Four-Part Brief

### 1. Done when

- `learn-mcp-step-12` is deployed to the smartyasmat234 Cloudflare account and its `/mcp` URL responds.
- `bulk_import_orders` accepts CSV text, validates the header, splits rows into batches, enqueues them on `learn-mcp-step-12-order-imports` wrapped in the tenant envelope, and returns an import ID immediately.
- The Worker's queue consumer writes each batch to Neon idempotently (import ID + row number), records failed rows with reasons, and re-checks membership/role before each consequential write.
- `learn-mcp-step-12-order-imports-dlq` catches messages that exhaust retries, and its consumer marks their rows failed so every import finishes.
- `get_import_status` reports rows done, rows failed with reasons, and completion — for the signed-in user's imports only.
- A mid-import removal/demotion test shows remaining batches refused, not written.
- Verified in Claude and ChatGPT; tests pass; submission checklist complete; tagged `step-12-done` in the fork.

### 2. Outcome

Stockroom customers can import years of CSV orders in the background: the tool answers at once with an import ID, batches flow through the queue at a pace Neon can handle, failures are retried then dead-lettered and reported row by row, and the chat keeps responding the whole time.

### 3. Context

- Bootcamp step 12 of 21, `step-12-queues`, built for the client Stockroom per this folder's `README.md` and repo `AGENTS.md`.
- Builds on step 11 (Durable Objects), copied only after brief approval.
- Isolated resources for this step (new ones only, nothing shared with earlier steps):
    - **Worker:** `learn-mcp-step-12` — serves `/mcp`, defines and binds the queues as both producer and consumer.
    - **D1:** `learn-mcp-step-12-auth` (`58ac1830-a190-4cf2-b2d6-66fdead85919`) — auth database, migrations applied local and remote, fresh `BETTER_AUTH_SECRET` in git-ignored `.dev.vars`.
    - **KV:** `SETTINGS_KV` (`02af5b9278874409b2e34870cba67d26`).
    - **Neon:** project `learn-mcp` on the smartyasmat234 account, branches `step-12-shared` and `step-12-enterprise`, both created from `production`.
    - **Hyperdrive:** shared `9c4591d772204025b82555d18a606cf4`, enterprise `ae88d082969a4c8190b427e161aa1b41`, query caching disabled, user `stockroom_connector`, never `neondb_owner`.
    - **Queues:** `learn-mcp-step-12-order-imports` (producer + consumer, DLQ attached) and `learn-mcp-step-12-order-imports-dlq` (dead-letter target with its own consumer).
    - `compatibility_date` is `2026-12-17` because that was the UTC date at setup; the local date was already 2026-12-18 and workerd rejects future dates.
    - Durable Object bindings from step 11 stay inside this Worker.

### 4. Format

- Deliverables in `step-12-queues/`: TypeScript (strict) Worker with the two tools + queue consumer, Zod 4 schemas, `wrangler` config with queue bindings, `package.json` scripts, migrations, `.dev.vars.example` only.
- Tool responses: structured content + short text summary, correct annotations, small paginated status output.
- Screenshots `claude.png` and `chatgpt.png` showing an import started and its status with failed rows.

### Constraints

- Standard MCP + MCP Apps APIs only (2026-07-28 spec); `createMcpHandler`, never `McpAgent`; no deprecated features.
- Every queue message carries the tenant envelope (`orgId`, `userId`, `requestId`); the consumer re-verifies membership and role against the database before each write; RLS enforced via one tenant helper through Hyperdrive.
- At-least-once delivery means every consumer write is idempotent; no state kept in Worker memory.
- No secrets committed; `.dev.vars` git-ignored. Learner-owned files untouched (`README.md`, `AGENTS.md`, `SUBMITTING.md`, `.claude/skills/`).

### Pass-or-Fail Checks

- [x] No cross-tenant leak: cross-tenant `get_import_status` refused in tests.
- [x] Consumer re-checks membership/role: mid-import removal test refused remaining rows.
- [x] Idempotency: duplicate delivery created no duplicate order in tests.
- [x] DLQ marks rows failed so the import finishes, tested.
- [x] No secrets, `.dev.vars`, or connection strings committed.
- [x] Typecheck PASS; tests 47 passed, 0 failed, 1 skipped.
- [x] Live in Claude: import completed with failed row reported.
- [x] Live in ChatGPT: import completed with failed row reported.

## Verification

- **Migrations:** `0001`–`0010` applied on both `step-12-shared` and `step-12-enterprise`.
- **RLS:** 11/12 tables enabled + forced on both branches (the 12th is `schema_migrations`); `stockroom_connector` has `rolbypassrls=false`.
- **Grant fix:** live test first failed with `permission denied for table imports` because migration `0009` had not granted the connector role on the new tables. Fixed in `0009` for `imports`/`import_rows` and in `0010_policy_grants.sql` for `policy_documents`/`policy_passages`; after that no table was missing connector grants on either branch.
- **Seed:** Personal's Company (`dad4b6ca-0435-4368-9af0-a33c8c71d8a4`) had 0 customers and 0 products on `step-12-shared`; seeded only that org to 8 customers, 9 products, 35 orders.
- **Live Claude PASS:** `bulk_import_orders` returned import `IMP-20261218-81C8023F`; `get_import_status` showed completed yes, rows done 2, rows failed 1 (row 3, unknown product `SKU-DOES-NOT-EXIST`), rows pending 0.
- **Live ChatGPT PASS:** import `IMP-20261218-5E7AB197`, completed yes, rows done 2, rows failed 1 (unknown product `SKU-DOES-NOT-EXIST`), rows pending 0..
- **Unauthenticated check:** `/mcp` returns 401 with `WWW-Authenticate`.
- **Queue consumers:** both queues show 1 consumer on script `learn-mcp-step-12`, DLQ attached to the main queue.

## File Uploads extension note

Today `bulk_import_orders` takes CSV as tool-argument text, which is fine for small files but awkward for years of orders. With the File Uploads extension the user would attach the CSV file instead; the tool would receive a file reference, stream and parse it server-side, validate the same header, and enqueue the same tenant-enveloped batches. The queue consumer, idempotency, DLQ handling, and `get_import_status` would not change at all — only how the CSV arrives changes.

## Reflection

- **Learned:** A queue tool should answer immediately with an import ID and let the consumer do the slow writing in batches. Because delivery is at-least-once, every write must be idempotent — here import ID plus row number with a unique constraint — and the consumer must re-check membership before writing, not trust the role from when the message was queued.
- **Hard:** The live test failed with `permission denied for table imports` even though tests passed, because the new tables had no grants for `stockroom_connector`. The same gap existed on the policy tables. I also had to move to a new Cloudflare and Neon account from this step because the old account hit its branch and Hyperdrive limits.
- **Next on my own:** Import a larger CSV with several hundred rows and watch batching, retries, and the DLQ in the Cloudflare dashboard, and test removing a user mid-import live instead of only in tests.
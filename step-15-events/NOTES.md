# Step 15 — Events

Live `/mcp` URL: https://learn-mcp-step-15.smartyasmat234.workers.dev/mcp

Live Worker Version ID: `f0d38014-1e35-4d1e-b0f5-4efe26f71867`

## Verification evidence

- Typecheck: PASS.
- Tests: 70 passed, 1 skipped, across 7 files.
- Unauthenticated `POST /mcp`: HTTP 401.
- **Claude:** `seed_demo_data` inserted 8 customers, 5 categories, 9 products, 35 orders, 51 order items. Events before: 0. Created order `ORD-2026-CFAE43AC` for Northwind Grocers, total 42.99. `list_recent_events` then returned the `order.created` event `evt_4864c68c-0c0b-4b67-86e4-ea4565a5e88f` at `2026-12-22T01:18:24.450Z`. No `sales.threshold_reached` event.
- **ChatGPT:** `seed_demo_data` inserted 0 rows because company data already existed; sample `CUST-001` / `SKU-101`. Events before: 1. Created new order `ORD-2026-572583B9`, quantity 1, total 42. Events after: 2, with matching `order.created` event `evt_25a8ed20-543c-4786-940d-5619bcfe24e`. No `sales.threshold_reached` event.
- **Screenshots:** all four files are present — `step-15-events/claude.png` (140159 bytes), `step-15-events/chatgpt.png` (82994 bytes), `step-15-events/images/claude.png` (140159 bytes), `step-15-events/images/chatgpt.png` (82994 bytes).

## Events extension support

Neither Claude nor ChatGPT showed a native Events subscription UI in this test. Verification used the `list_recent_events` fallback, which is what the README allows. Native event delivery was not observed in either client. Per the README's client support matrix note (as of November 2026): no Events support in Claude yet; webhook-only support in ChatGPT.

## Honest failures found during live testing

1. There was no client-callable seed tool. Added `seed_demo_data`.
2. The `staging.flat_sales` `INSERT` grant was missing for `stockroom_connector`; fixed in migration `0014` on both `step-15-shared` and `step-15-enterprise`.
3. The seed test used an in-memory fake driver, so it could not catch the missing grant. The test now checks the connector grants parsed from the migrations.
4. Both clients held stale tool lists until their connectors were removed and re-added.

## Submission checklist

- [ ] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-15-events/` and pushed to your fork
- [x] No secrets are committed (`.dev.vars.example` only)
- [x] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [x] Tenant isolation: events and subscriptions never cross companies, and the test for it passes
- [x] It works in claude.ai or Claude Desktop. If Claude doesn't support this extension yet, the rest of the server still works there and your NOTES.md records the support status from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)
- [x] It works in ChatGPT (custom MCP server), with the same exception and NOTES.md entry if ChatGPT doesn't support this extension yet
- [ ] Project defence recorded (up to five minutes: it works, one tool end to end, one tenant-isolation decision, one change you made; see [SUBMITTING.md](../SUBMITTING.md#10-defend-your-project)) and its link added to this step's NOTES.md
- [x] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (add more files if you need them, and crop out anything private), showing an event being received (or a note on client support if it isn't available yet) in **Claude** and **ChatGPT**
- [x] NOTES.md starts with this step's live `/mcp` URL
- [x] **[Reflection](../docs/take-charge-of-your-own-learning.md#after-each-step-reflect):** `NOTES.md` ends with three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own
- [ ] Tagged `step-15-done` and pushed (in GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submitted once through the [form](https://forms.gle/u1m8F7UjDJxk3J9M6), or your response there updated: fork URL, the last step you completed and its live server URL (see [SUBMITTING.md](../SUBMITTING.md#8-submit-your-work))

### Checklist items NOT proven

- Fork synced with the bootcamp repo.
- Code pushed to the fork (the step-15 files are present locally but uncommitted and unpushed).
- Project defence recorded and its link added to `NOTES.md`.
- Tagged `step-15-done` and pushed.
- Submission form completed or updated.

## Reflection

What I learned: I learned how events flow from a transactional outbox through a queue to per-user Durable Objects, and why the fallback tool matters when clients do not support the Events extension yet.
What was hard and how I got past it: It was hard when live testing failed because my company had no data and the connector role could not insert `staging.flat_sales`; I added `seed_demo_data`, fixed the missing grant in migration 0014, and changed the seed test to enforce the real connector grants.
What I will learn next on my own: I will learn how the MCP Events poll, push and webhook delivery modes work in more detail and how to test native event subscriptions when clients add support.

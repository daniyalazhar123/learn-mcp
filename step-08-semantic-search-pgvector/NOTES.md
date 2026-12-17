https://learn-mcp-step-08.smartydaniazhar234.workers.dev/mcp

# Step 08 — Semantic Search with pgvector

## Goal
Add tenant-isolated semantic search over company policy documents and catalog product descriptions using `pgvector` on Neon and real Workers AI `@cf/baai/bge-m3` (1,024-dim) embeddings.
Every document, passage, and product is scoped to the signed-in user's company via `org_id` + `FORCE ROW LEVEL SECURITY`.
No tool accepts `org_id` or `user_id` as input — tenant context always comes from the verified OAuth token.

## Infra & Deployment
- **Live MCP URL:** https://learn-mcp-step-08.smartydaniazhar234.workers.dev/mcp
- **Worker Version ID:** `76c43503-8587-4bde-a025-3d4ee9a7fd95`
- **Workers AI:** `AI` binding (`@cf/baai/bge-m3`, 1,024 dimensions)
- **D1:** `learn-mcp-step-08-auth` — id `2d9bb5dd-3d66-4776-90d0-8b9bce29231c`
- **KV:** `SETTINGS_KV` — id `a05d49d6ea5f402ba075f6d3a145d7b2`
- **Hyperdrive shared:** `b20a4c226af44819bc9f279d918cb774` — Neon branch `step-08-shared` (`caching.disabled = true`)
- **Hyperdrive enterprise:** `3ae63655cd624e3d9807fb285abbe11c` — Neon branch `step-08-enterprise` (`caching.disabled = true`)

## What Was Built
- `db/migrations/0006_policy_pgvector.sql` + non-destructive `db/migrations/0008_fix_policy_pgvector_schema.sql`:
  - `vector` extension, `TEXT`-keyed `policy_documents (org_id, document_id)` and `policy_passages (org_id, document_id, line)` with composite `(org_id, ...)` PK/FK/UNIQUE constraints.
  - `products.description` and `products.description_embedding vector(1024)`.
  - HNSW cosine indexes (`policy_passages_embedding_hnsw_idx`, `products_description_embedding_hnsw_idx`, no `ivfflat`).
  - `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` with `TEXT` `tenant_isolation` policies on `products`, `policy_documents`, and `policy_passages`, plus least-privilege `SELECT, INSERT, UPDATE, DELETE` `GRANT`s (and `REVOKE TRUNCATE`) for `stockroom_connector`.
- `src/embeddings.ts` & `src/server.ts`:
  - Real Workers AI `@cf/baai/bge-m3` embeddings in production (`USE_TEST_EMBEDDER=1` reserved strictly for offline unit tests/CI).
  - `add_policy_document` — admin-only (`isCompanyAdmin(ctx.role)`, `403 Forbidden` for members), splits one passage per rule (1-based `line`), and atomically replaces previous versions per `(org_id, document_id)` inside `forTenant(ctx, ...)`.
  - `search_sales_policy` — returns top 3 tenant-scoped passages citing `document` + `line` + `similarity`, and abstains (`abstained: true`) below `POLICY_SIMILARITY_THRESHOLD = 0.45`.
  - `find_products` — tenant-scoped semantic product search (`PRODUCT_SIMILARITY_THRESHOLD = 0.35`) with lazy `@cf/baai/bge-m3` backfill when `description_embedding IS NULL`.
- Retrieval benchmark (`evals/retrieval.json`, 12 questions / 6 per company):
  - `found-in-the-top-three`: **10/10**
  - `correct abstentions`: **2/2**
  - Chosen thresholds: **`0.45`** (policies) and **`0.35`** (products)

## Verification — PASS

Tested live in **Claude** and **ChatGPT** with `learn-mcp-step-08` connected (`Version ID: 76c43503-8587-4bde-a025-3d4ee9a7fd95`):

- [x] `npm run typecheck` & `npm test` — PASS (`3 passed (3)` files, `33 passed | 1 skipped (34)`)
- [x] `npx wrangler deploy` — PASS (`https://learn-mcp-step-08.smartydaniazhar234.workers.dev/mcp`, Version ID `76c43503-8587-4bde-a025-3d4ee9a7fd95`)
- [x] `add_policy_document` — admin policy upload & atomic version replacement under `Personal's Company` (PASS in Claude & ChatGPT)
- [x] `search_sales_policy` (cited answer) — returned **Line 1** citation with similarity **`0.63`** (PASS in Claude & ChatGPT)
- [x] `search_sales_policy` (Mars off-topic abstention) — returned **`abstained: true`** below threshold `0.45` without guessing (PASS in Claude & ChatGPT)
- [x] `find_products` — `"cardboard boxes for heavy wholesale shipments"` returned **`SKU-101`** (*Corrugated Shipping Boxes (25-pack)*) with similarity **`0.779`** in Claude and **`77.94%`** in ChatGPT; threshold kept at **`0.35`** (not lowered), and `description_embedding` was generated via real **`@cf/baai/bge-m3`** lazy backfill (PASS in Claude & ChatGPT)

### Key Verification & Operational Facts
- **`stockroom_connector` sync across Neon & Hyperdrive:** Synced `stockroom_connector` credentials on both Neon branches (`step-08-shared` and `step-08-enterprise`) and updated both Step 08 Hyperdrive configs (`b20a4c226af44819bc9f279d918cb774` and `3ae63655cd624e3d9807fb285abbe11c`) with `caching.disabled = true`; verified `stockroom_connector` connection **PASS** on both branches (no passwords or connection strings recorded).
- **`Personal's Company` catalog seed:** `"Personal's Company"` initially had `0` rows in `public.products` on `step-08-shared`; seeded the company catalog so all **`9` products** and **`9` descriptions** were populated on `step-08-shared` while keeping existing policy documents intact.
- **`find_products` live verification:** Passed live in Claude (`SKU-101` *Corrugated Shipping Boxes*, similarity **`0.779`**) and ChatGPT (**`77.94%`**) with `PRODUCT_SIMILARITY_THRESHOLD = 0.35` unchanged (not lowered) and real Workers AI **`@cf/baai/bge-m3`** embeddings generated via lazy backfill.
- **Screenshots:** `claude.png`, `chatgpt.png`, `claude-isolation.png`, `chatgpt-isolation.png`.

Reflection
The deterministic test embedding is good enough for the bootcamp check (right passage ranked first), but similarity 0.283 is low — a real embedding model (e.g. OpenAI / Voyage / Gemini embeddings) would give much higher, more meaningful scores. The pgvector + RLS plumbing is the real deliverable here, and it works.
Duplicate note: running add_policy_document 3 times created 3 copies of the same policy in one org. Search still returned the right passage, but in production add should dedupe by title / document hash.
Production note: never paste DB passwords / connection strings in chat. Rotate stockroom_connector passwords after Step 08 and update Hyperdrive / .dev.vars accordingly.
Security note
No secrets are stored in this repo. .dev.vars is git-ignored. Do not paste connection strings or passwords in chat or screenshots.

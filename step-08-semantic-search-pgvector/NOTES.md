Step 08 — Semantic Search with pgvector
Goal
Add tenant-isolated semantic search over company policy documents using pgvector.
Every document / passage is scoped to the signed-in user's company via org_id + forced RLS.
No tool accepts org_id / user_id as input — it always comes from the verified OAuth JWT.

What was built
db/migrations/0006_policy_pgvector.sql
Extension vector
policy_documents (id, org_id, title, source, created_at)
policy_passages (id, org_id, document_id, chunk_index, content, embedding vector(1024))
ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY on both tables
RLS policy tenant_isolation: org_id = current_setting('app.tenant_id', true)::uuid
GRANT SELECT, INSERT, UPDATE, DELETE on both tables to stockroom_connector
src/server.ts (via insert08.ps1)
buildTestEmbedding(text) — deterministic 1024-dim test embedding (hashed word buckets, L2-normalised)
formatVector(vec) — formats embedding as pgvector literal
Tool add_policy_document(title, content) — splits content on blank lines, inserts one passage per chunk
Tool semantic_search(query, limit) — ORDER BY embedding <=> $query_vector, returns 1 - distance as similarity
Both tools go through forTenant(ctx, ...) — transaction + set_config('app.tenant_id', ctx.orgId, true)
wrangler.jsonc — Step 08 D1 (learn-mcp-step-08-auth), KV SETTINGS_KV, Hyperdrive shared + enterprise
Infra
Worker: https://learn-mcp-step-08.smartydaniazhar234.workers.dev/mcp
D1: learn-mcp-step-08-auth — id 2d9bb5dd-3d66-4776-90d0-8b9bce29231c
KV: SETTINGS_KV — id a05d49d6ea5f402ba075f6d3a145d7b2
Hyperdrive shared: b20a4c226af44819bc9f279d918cb774 — Neon branch step-08-shared
Hyperdrive enterprise: 3ae63655cd624e3d9807fb285abbe11c — Neon branch step-08-enterprise
Verification — PASS
Tested in Claude + ChatGPT with Step 08 MCP server connected.

Test	Result
npx tsc --noEmit	PASS — no errors
npx wrangler deploy	PASS — Uploaded learn-mcp-step-08, Version ID 9ec4f5ac-85f6-4a87-8f05-7535653c83c2
add_policy_document — "Winter Return Policy" (3 sentences, 1 passage) — Claude	PASS — stored as 1 passage under Personal's Company
semantic_search — "can I return my winter jacket?" (same org) — Claude	PASS — returned the Winter Return Policy passage, similarity 0.283
add_policy_document — "Winter Return Policy" — ChatGPT	PASS — stored as 1 passage under Personal's Company
semantic_search — "can I return my winter jacket?" (same org) — ChatGPT	PASS — returned the Winter Return Policy passage, similarity 0.2831
semantic_search — same query from second org / second Gmail (smartydaniazhar715@gmail.com) — Claude	PASS — "No matching policy passages found" (tenant isolation)
semantic_search — same query before add — ChatGPT	PASS — Matching policy passages: 0 / No matching results
Screenshots: images/claude.png (add + search), images/chatgpt.png (before-add 0 passages + add + search), images/claude-isolation.png (second-org search - No matching), images/chatgpt-isolation.png (before-add search - 0 passages)

Bug found + fix
Symptom: permission denied for table policy_documents / policy_passages on both add and search.
Cause: 0006 created the tables, but stockroom_connector had no GRANT / RLS policy on the new tables.
Fix: ran on BOTH step-08-shared and step-08-enterprise in Neon SQL Editor (11 queries each, Statement executed successfully):
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO stockroom_connector;
DROP POLICY IF EXISTS tenant_isolation ON policy_documents;
CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::uuid);
DROP POLICY IF EXISTS tenant_isolation ON policy_passages;
CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::uuid);
Note: the two yellow Policy "tenant_isolation" ... does not exist, skipping warnings on first run are harmless — DROP IF EXISTS on a policy that never existed.
Reflection
The deterministic test embedding is good enough for the bootcamp check (right passage ranked first), but similarity 0.283 is low — a real embedding model (e.g. OpenAI / Voyage / Gemini embeddings) would give much higher, more meaningful scores. The pgvector + RLS plumbing is the real deliverable here, and it works.
Duplicate note: running add_policy_document 3 times created 3 copies of the same policy in one org. Search still returned the right passage, but in production add should dedupe by title / document hash.
Production note: never paste DB passwords / connection strings in chat. Rotate stockroom_connector passwords after Step 08 and update Hyperdrive / .dev.vars accordingly.
Security note
No secrets are stored in this repo. .dev.vars is git-ignored. Do not paste connection strings or passwords in chat or screenshots.

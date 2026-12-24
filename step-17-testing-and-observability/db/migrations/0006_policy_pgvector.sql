-- Step 08: Semantic search with pgvector
-- policy_documents + policy_passages, embedding vector(1024), RLS FORCED

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Documents table: ek document = ek policy file / note
CREATE TABLE IF NOT EXISTS policy_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Passages table: document ke chhote tukre + unki embedding
CREATE TABLE IF NOT EXISTS policy_passages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  document_id UUID NOT NULL REFERENCES policy_documents(id) ON DELETE CASCADE,
  chunk_index INT NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1024),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index)
);

-- 3. Fast vector search ke liye index
CREATE INDEX IF NOT EXISTS policy_passages_embedding_idx
  ON policy_passages USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 100);

CREATE INDEX IF NOT EXISTS policy_passages_org_idx
  ON policy_passages (org_id);

-- 4. RLS ON + FORCED - Step 07 wali tarah, koi bypass nahi
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

-- 5. Policies: sirf apni org ka data
DROP POLICY IF EXISTS policy_documents_tenant ON policy_documents;
CREATE POLICY policy_documents_tenant ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::uuid);

DROP POLICY IF EXISTS policy_passages_tenant ON policy_passages;
CREATE POLICY policy_passages_tenant ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::uuid);
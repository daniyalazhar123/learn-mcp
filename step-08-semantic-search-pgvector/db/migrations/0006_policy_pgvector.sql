-- Migration 0006: Search by meaning with pgvector (Step 08).
--
-- Non-destructive baseline migration:
--   - On a fresh database, creates TEXT-keyed policy_documents and policy_passages (with org_id
--     in every PRIMARY KEY and FOREIGN KEY), adds products.description + description_embedding,
--     creates HNSW cosine indexes, forces Row-Level Security, and grants least-privilege access
--     to stockroom_connector.
--   - On an existing branch where an earlier draft created policy_documents with org_id UUID,
--     CREATE TABLE IF NOT EXISTS safely skips without dropping data, and TEXT-only index/policy
--     clauses are guarded so migration 0008 can convert the tables in place with zero data loss.

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Company policy documents (one row per named policy document per company).
CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id      TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  title       TEXT NOT NULL CHECK (length(trim(title)) > 0),
  source      TEXT NOT NULL DEFAULT 'mcp' CHECK (length(trim(source)) > 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id),
  UNIQUE (org_id, title)
);

-- 2. Policy passages (one row per numbered rule/line, citing document + 1-based line).
CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id      TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  line        INTEGER NOT NULL CHECK (line > 0),
  content     TEXT NOT NULL CHECK (length(trim(content)) > 0),
  embedding   vector(1024) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- 3. Add product descriptions and 1,024-dim description embeddings to public.products.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Populate one plain sentence per sample SKU across existing rows.
-- Temporarily lift FORCE RLS inside this transaction so the owner migration can backfill
-- descriptions across all seeded tenants, then immediately restore FORCE RLS below.
ALTER TABLE public.products NO FORCE ROW LEVEL SECURITY;

UPDATE public.products
SET description = CASE product_id
  WHEN 'SKU-101' THEN 'Double-wall corrugated cardboard boxes for heavy wholesale parcel and freight shipments.'
  WHEN 'SKU-102' THEN 'Direct-thermal adhesive shipping labels compatible with warehouse barcode and parcel printers.'
  WHEN 'SKU-103' THEN 'High-tack acrylic carton-sealing packing tape rolls for closing corrugated shipping boxes.'
  WHEN 'SKU-201' THEN 'Bright white letter-size multipurpose copy and laser printer paper packed ten reams per case.'
  WHEN 'SKU-202' THEN 'Smooth quick-drying black refillable rollerball gel pens for office desks and front counters.'
  WHEN 'SKU-301' THEN 'Cordless industrial laser barcode reader for warehouse inventory counts, receiving, and picking.'
  WHEN 'SKU-302' THEN 'Heavy-duty steel banding, tensioner, and seal kit for securing heavy warehouse freight pallets.'
  WHEN 'SKU-401' THEN 'Dark-roast whole-bean Arabica espresso coffee roasted for office breakrooms and cafe grinders.'
  WHEN 'SKU-501' THEN 'Insulated cold-chain box liners that keep temperature-sensitive vaccines, biologics, and perishable food cold during transit.'
  ELSE 'Catalog item ' || name || ' distributed by Stockroom.'
END
WHERE trim(description) = '';

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;

-- 4. HNSW cosine-distance indexes for pgvector similarity search.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
  ON public.products USING hnsw (description_embedding vector_cosine_ops);

-- 5. Enable and FORCE Row-Level Security on policy tables.
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;

-- Guard TEXT-only composite index and TEXT RLS policies when a legacy pre-0008 table still
-- has org_id typed as non-TEXT; migration 0008 converts legacy tables in place and applies them.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'policy_documents'
      AND column_name = 'org_id'
      AND data_type = 'text'
  ) THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS policy_passages_org_doc_idx ON public.policy_passages (org_id, document_id)';

    EXECUTE 'DROP POLICY IF EXISTS policy_documents_tenant ON public.policy_documents';
    EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents';
    EXECUTE 'CREATE POLICY tenant_isolation ON public.policy_documents FOR ALL '
         || 'USING (org_id = current_setting(''app.tenant_id'', true)) '
         || 'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))';

    EXECUTE 'DROP POLICY IF EXISTS policy_passages_tenant ON public.policy_passages';
    EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages';
    EXECUTE 'CREATE POLICY tenant_isolation ON public.policy_passages FOR ALL '
         || 'USING (org_id = current_setting(''app.tenant_id'', true)) '
         || 'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))';
  END IF;
END
$$;

-- 6. Least-privilege permissions for stockroom_connector (no TRUNCATE, no BYPASSRLS).
REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.policy_documents,
  public.policy_passages
TO stockroom_connector;

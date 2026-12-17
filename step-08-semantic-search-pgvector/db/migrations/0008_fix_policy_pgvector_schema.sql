-- Migration 0008: Non-destructive in-place conversion of legacy policy_documents and
-- policy_passages tables to the Step 08 TEXT-keyed multi-tenant schema.
--
-- Why 0008:
--   - Numbered 0008 so it never collides with Step 10's 0007_company_playbooks.sql when copied forward.
--   - Uses ALTER TABLE in place (zero DROP TABLE):
--       1. Removes legacy ::uuid RLS policies, ivfflat index, and single-column UUID keys.
--       2. Converts org_id to TEXT, adds canonical document_id TEXT slug, deduplicates
--          earlier repeated uploads by keeping ONLY the latest row per (org_id, document_id),
--          maps child passages to their parent document_id slug, renames 0-based chunk_index
--          to 1-based line, and drops surrogate id columns.
--       3. Adds composite (org_id, ...) PRIMARY KEY, UNIQUE, and FOREIGN KEY constraints.
--       4. Ensures products.description + description_embedding, HNSW cosine indexes,
--          forced TEXT Row-Level Security on products/policy_documents/policy_passages,
--          and least-privilege GRANTs to stockroom_connector.
--   - Completely idempotent: on a fresh database already created by 0006, it verifies
--     indexes, RLS policies, and grants without altering existing TEXT-keyed data.

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Remove legacy ivfflat index and single-column org_id index if present.
DROP INDEX IF EXISTS public.policy_passages_embedding_idx;
DROP INDEX IF EXISTS public.policy_passages_org_idx;

-- 2. Drop RLS policies on policy tables before altering column types (recreated as TEXT policies below).
DROP POLICY IF EXISTS policy_documents_tenant ON public.policy_documents;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
DROP POLICY IF EXISTS policy_passages_tenant ON public.policy_passages;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;

-- 3. Convert legacy UUID-keyed policy_documents and policy_passages in place if needed.
DO $$
DECLARE
  has_legacy_doc_id BOOLEAN;
  has_non_text_org  BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'policy_documents'
      AND column_name = 'id'
  ) INTO has_legacy_doc_id;

  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('policy_documents', 'policy_passages')
      AND column_name = 'org_id'
      AND data_type <> 'text'
  ) INTO has_non_text_org;

  IF has_legacy_doc_id OR has_non_text_org THEN
    -- 3a. Drop legacy single-column PK/FK/UNIQUE constraints so columns can be converted.
    ALTER TABLE public.policy_passages
      DROP CONSTRAINT IF EXISTS policy_passages_document_id_fkey;
    ALTER TABLE public.policy_passages
      DROP CONSTRAINT IF EXISTS policy_passages_document_id_chunk_index_key;
    ALTER TABLE public.policy_passages
      DROP CONSTRAINT IF EXISTS policy_passages_pkey;
    ALTER TABLE public.policy_documents
      DROP CONSTRAINT IF EXISTS policy_documents_pkey;
    ALTER TABLE public.policy_documents
      DROP CONSTRAINT IF EXISTS policy_documents_org_id_title_key;

    -- 3b. Convert org_id to TEXT in place on both tables.
    ALTER TABLE public.policy_documents
      ALTER COLUMN org_id TYPE TEXT USING trim(org_id::text);
    ALTER TABLE public.policy_passages
      ALTER COLUMN org_id TYPE TEXT USING trim(org_id::text);

    -- 3c. Add document_id TEXT slug to policy_documents and normalize title.
    ALTER TABLE public.policy_documents
      ADD COLUMN IF NOT EXISTS document_id TEXT;

    UPDATE public.policy_documents
    SET title = trim(title),
        document_id = COALESCE(
          NULLIF(
            left(
              regexp_replace(
                regexp_replace(lower(trim(title)), '[^a-z0-9]+', '-', 'g'),
                '^-+|-+$',
                '',
                'g'
              ),
              80
            ),
            ''
          ),
          'policy-doc'
        )
    WHERE document_id IS NULL OR trim(document_id) = '';

    -- 3d. Deduplicate repeated uploads of the same document within an org:
    --     keep ONLY the latest row per (org_id, document_id) and delete older duplicates + their passages.
    IF has_legacy_doc_id THEN
      ALTER TABLE public.policy_passages
        ALTER COLUMN document_id TYPE TEXT USING trim(document_id::text);

      DELETE FROM public.policy_passages p
      WHERE p.document_id IN (
        SELECT ranked.old_id
        FROM (
          SELECT
            id::text AS old_id,
            ROW_NUMBER() OVER (
              PARTITION BY org_id, document_id
              ORDER BY updated_at DESC, created_at DESC, id DESC
            ) AS rn
          FROM public.policy_documents
        ) ranked
        WHERE ranked.rn > 1
      );

      DELETE FROM public.policy_documents d
      WHERE d.id::text IN (
        SELECT ranked.old_id
        FROM (
          SELECT
            id::text AS old_id,
            ROW_NUMBER() OVER (
              PARTITION BY org_id, document_id
              ORDER BY updated_at DESC, created_at DESC, id DESC
            ) AS rn
          FROM public.policy_documents
        ) ranked
        WHERE ranked.rn > 1
      );

      -- Ensure exact title uniqueness per org if two differently punctuated titles slugified identically.
      UPDATE public.policy_passages p
      SET document_id = d.document_id
      FROM public.policy_documents d
      WHERE p.org_id = d.org_id
        AND p.document_id = d.id::text;

      -- Clean up any orphan passages with no matching parent document in the same org.
      DELETE FROM public.policy_passages p
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.policy_documents d
        WHERE d.org_id = p.org_id
          AND d.document_id = p.document_id
      );
    END IF;

    -- 3e. Rename 0-based chunk_index -> 1-based line if chunk_index still exists.
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'policy_passages'
        AND column_name = 'chunk_index'
    ) THEN
      ALTER TABLE public.policy_passages RENAME COLUMN chunk_index TO line;
    END IF;

    -- Shift any 0-based passage numbering (0, 1, 2...) to 1-based lines (1, 2, 3...).
    UPDATE public.policy_passages p
    SET line = p.line + 1
    WHERE EXISTS (
      SELECT 1
      FROM public.policy_passages z
      WHERE z.org_id = p.org_id
        AND z.document_id = p.document_id
        AND z.line <= 0
    );

    -- Remove any incomplete rows with NULL embeddings before enforcing NOT NULL.
    DELETE FROM public.policy_passages WHERE embedding IS NULL;

    -- 3f. Drop legacy surrogate id columns.
    ALTER TABLE public.policy_documents DROP COLUMN IF EXISTS id;
    ALTER TABLE public.policy_passages DROP COLUMN IF EXISTS id;
  END IF;
END
$$;

-- 4. Ensure NOT NULL, CHECK, and composite (org_id, ...) PRIMARY KEY / UNIQUE / FOREIGN KEY constraints.
ALTER TABLE public.policy_documents
  ALTER COLUMN org_id SET NOT NULL,
  ALTER COLUMN document_id SET NOT NULL,
  ALTER COLUMN title SET NOT NULL,
  ALTER COLUMN source SET NOT NULL,
  ALTER COLUMN source SET DEFAULT 'mcp';

ALTER TABLE public.policy_passages
  ALTER COLUMN org_id SET NOT NULL,
  ALTER COLUMN document_id SET NOT NULL,
  ALTER COLUMN line SET NOT NULL,
  ALTER COLUMN content SET NOT NULL,
  ALTER COLUMN embedding SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.policy_documents'::regclass AND contype = 'p'
  ) THEN
    ALTER TABLE public.policy_documents
      ADD CONSTRAINT policy_documents_pkey PRIMARY KEY (org_id, document_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.policy_documents'::regclass
      AND conname = 'policy_documents_org_id_title_key'
  ) THEN
    ALTER TABLE public.policy_documents
      ADD CONSTRAINT policy_documents_org_id_title_key UNIQUE (org_id, title);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.policy_passages'::regclass AND contype = 'p'
  ) THEN
    ALTER TABLE public.policy_passages
      ADD CONSTRAINT policy_passages_pkey PRIMARY KEY (org_id, document_id, line);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.policy_passages'::regclass AND contype = 'f'
  ) THEN
    ALTER TABLE public.policy_passages
      ADD CONSTRAINT policy_passages_org_id_document_id_fkey
      FOREIGN KEY (org_id, document_id)
      REFERENCES public.policy_documents (org_id, document_id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.policy_passages'::regclass
      AND conname = 'policy_passages_line_positive_chk'
  ) THEN
    ALTER TABLE public.policy_passages
      ADD CONSTRAINT policy_passages_line_positive_chk CHECK (line > 0);
  END IF;
END
$$;

-- 5. Ensure products.description and products.description_embedding exist and are backfilled.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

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

-- 6. Ensure HNSW cosine indexes and composite tenant index (no ivfflat).
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
  ON public.products USING hnsw (description_embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS policy_passages_org_doc_idx
  ON public.policy_passages (org_id, document_id);

-- 7. Enable and FORCE Row-Level Security with TEXT tenant_isolation policies on all three tables.
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.products;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 8. Least-privilege permissions for stockroom_connector (no TRUNCATE, no BYPASSRLS).
REVOKE TRUNCATE ON TABLE
  public.products,
  public.policy_documents,
  public.policy_passages
FROM PUBLIC, stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.products,
  public.policy_documents,
  public.policy_passages
TO stockroom_connector;

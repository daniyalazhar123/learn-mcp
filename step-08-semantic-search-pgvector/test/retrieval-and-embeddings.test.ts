import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  cosineSimilarity,
  deterministicTestEmbed,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  embedText,
  embedTexts,
  POLICY_SIMILARITY_THRESHOLD,
  slugifyDocumentTitle,
  splitPolicyPassages,
} from "../src/embeddings";
import { SAMPLE_COMPANY_POLICIES } from "../src/sample-policies";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    TEST_MIGRATION_0006_SQL: string;
    TEST_MIGRATION_0008_SQL: string;
    TEST_RETRIEVAL_EVAL_JSON: string;
  }
}

describe("Workers AI bge-m3 embedder and env-selected deterministic test embedder", () => {
  it("calls Workers AI @cf/baai/bge-m3 in production mode (when USE_TEST_EMBEDDER is unset)", async () => {
    const calls: Array<{ model: string; input: unknown }> = [];
    const fakeVector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) =>
      i === 0 ? 1 : 0,
    );

    const prodEnv = {
      USE_TEST_EMBEDDER: "",
      AI: {
        async run(model: string, input: unknown) {
          calls.push({ model, input });
          return { data: [fakeVector, fakeVector] };
        },
      },
    };

    const vectors = await embedTexts(["discount policy", "cold chain liner"], prodEnv);
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe("@cf/baai/bge-m3");
    expect(EMBEDDING_MODEL).toBe("@cf/baai/bge-m3");
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(1024);
  });

  it("fails loudly if Workers AI returns wrong dimensions or missing vectors", async () => {
    const badDimEnv = {
      USE_TEST_EMBEDDER: "",
      AI: {
        async run() {
          return { data: [new Array<number>(768).fill(0.1)] };
        },
      },
    };

    await expect(embedText("hello", badDimEnv)).rejects.toThrow(/1024/);

    const missingAiEnv = {
      USE_TEST_EMBEDDER: "",
    };
    await expect(embedText("hello", missingAiEnv)).rejects.toThrow(/AI binding/i);
  });

  it("uses the deterministic 1024-dim test embedder ONLY when USE_TEST_EMBEDDER=1", async () => {
    let aiCalled = false;
    const testEnv = {
      USE_TEST_EMBEDDER: "1",
      AI: {
        async run() {
          aiCalled = true;
          return { data: [] };
        },
      },
    };

    const vec = await embedText("can I give a 15% discount to a new customer?", testEnv);
    expect(aiCalled).toBe(false);
    expect(vec).toHaveLength(1024);
    const norm = Math.sqrt(vec.reduce((sum: number, v: number) => sum + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);
    expect(vec).toEqual(deterministicTestEmbed("can I give a 15% discount to a new customer?"));
  });

  it("splits policy documents into one passage per rule with 1-based line citations", () => {
    const passages = splitPolicyPassages(
      [
        "# Discount Policy",
        "",
        "1. First-time buyers may receive at most a 5% introductory discount.",
        "2. Repeat orders of 50 or more cases qualify for up to a 10% volume discount.",
      ].join("\n"),
    );

    expect(passages).toEqual([
      {
        line: 1,
        content: "1. First-time buyers may receive at most a 5% introductory discount.",
      },
      {
        line: 2,
        content: "2. Repeat orders of 50 or more cases qualify for up to a 10% volume discount.",
      },
    ]);
    expect(slugifyDocumentTitle("  Discount Policy! ")).toBe("discount-policy");
  });
});

describe("migration 0006_policy_pgvector.sql schema, RLS, HNSW, and connector grants", () => {
  it("uses org_id TEXT, composite org_id keys/FKs, HNSW index, products description, FORCE RLS, and stockroom_connector GRANTs", () => {
    const sql = (env as unknown as { TEST_MIGRATION_0006_SQL: string }).TEST_MIGRATION_0006_SQL;
    expect(sql.length).toBeGreaterThan(100);

    // Strip SQL line comments for structural checks
    const clean = sql.replace(/--[^\n]*/g, "");
    const upper = clean.toUpperCase();

    expect(upper).toContain("CREATE EXTENSION IF NOT EXISTS VECTOR");
    // Must use TEXT org_id (matching 0001-0005), never UUID org_id column or ::uuid cast in policies
    expect(upper).not.toMatch(/\bORG_ID\s+UUID\b/);
    expect(upper).not.toContain("::UUID");

    // Composite primary key and foreign key carrying org_id
    expect(upper).toMatch(/PRIMARY\s+KEY\s*\(\s*ORG_ID\s*,\s*DOCUMENT_ID\s*\)/);
    expect(upper).toMatch(/PRIMARY\s+KEY\s*\(\s*ORG_ID\s*,\s*DOCUMENT_ID\s*,\s*LINE\s*\)/);
    expect(upper).toMatch(
      /FOREIGN\s+KEY\s*\(\s*ORG_ID\s*,\s*DOCUMENT_ID\s*\)\s*REFERENCES\s+PUBLIC\.POLICY_DOCUMENTS\s*\(\s*ORG_ID\s*,\s*DOCUMENT_ID\s*\)/,
    );

    // Products description + description_embedding vector(1024)
    expect(upper).toContain("DESCRIPTION");
    expect(upper).toContain("DESCRIPTION_EMBEDDING");
    expect(upper).toContain("VECTOR(1024)");

    // HNSW vector index, NOT ivfflat
    expect(upper).toContain("USING HNSW");
    expect(upper).not.toContain("USING IVFFLAT");

    // Forced RLS + tenant_isolation policies + connector GRANTs
    expect(upper).toContain("ALTER TABLE PUBLIC.POLICY_DOCUMENTS ENABLE ROW LEVEL SECURITY");
    expect(upper).toContain("ALTER TABLE PUBLIC.POLICY_DOCUMENTS FORCE ROW LEVEL SECURITY");
    expect(upper).toContain("ALTER TABLE PUBLIC.POLICY_PASSAGES ENABLE ROW LEVEL SECURITY");
    expect(upper).toContain("ALTER TABLE PUBLIC.POLICY_PASSAGES FORCE ROW LEVEL SECURITY");
    expect(upper).toMatch(
      /GRANT\s+SELECT\s*,\s*INSERT\s*,\s*UPDATE\s*,\s*DELETE\s+ON[\s\S]*POLICY_DOCUMENTS[\s\S]*POLICY_PASSAGES[\s\S]*TO\s+STOCKROOM_CONNECTOR/,
    );
    // Must be non-destructive: never DROP TABLE in 0006 or 0008
    expect(upper).not.toContain("DROP TABLE");

    const sql0008 = (env as unknown as { TEST_MIGRATION_0008_SQL: string }).TEST_MIGRATION_0008_SQL;
    expect(sql0008.length).toBeGreaterThan(100);
    const clean0008 = sql0008.replace(/--[^\n]*/g, "").toUpperCase();
    expect(clean0008).not.toContain("DROP TABLE");
    expect(clean0008).toContain("ALTER COLUMN ORG_ID TYPE TEXT");
    expect(clean0008).toContain("RENAME COLUMN CHUNK_INDEX TO LINE");
    expect(clean0008).toContain("USING HNSW");
    expect(clean0008).toContain("DROP INDEX IF EXISTS PUBLIC.POLICY_PASSAGES_EMBEDDING_IDX");
    expect(clean0008).toContain("FORCE ROW LEVEL SECURITY");
    expect(clean0008).toContain("TO STOCKROOM_CONNECTOR");
  });
});

describe("CI retrieval benchmark (evals/retrieval.json — 12 questions across 2 companies)", () => {
  it("achieves 10/10 found-in-top-three and 2/2 abstentions with strict per-company scoping", () => {
    const raw = (env as unknown as { TEST_RETRIEVAL_EVAL_JSON: string }).TEST_RETRIEVAL_EVAL_JSON;
    expect(raw.trim().length).toBeGreaterThan(0);

    const parsed = JSON.parse(raw) as {
      threshold: number;
      questions: Array<{
        id: string;
        company: string;
        question: string;
        expected: "abstain" | { document: string; line: number };
      }>;
    };

    expect(parsed.questions).toHaveLength(12);
    const companies = [...new Set(parsed.questions.map((q) => q.company))];
    expect(companies).toHaveLength(2);
    for (const company of companies) {
      const companyQs = parsed.questions.filter((q) => q.company === company);
      expect(companyQs).toHaveLength(6);
      expect(companyQs.filter((q) => q.expected === "abstain")).toHaveLength(1);
      expect(companyQs.filter((q) => q.expected !== "abstain")).toHaveLength(5);
    }

    // Build embedded passage index per company
    const threshold = parsed.threshold ?? POLICY_SIMILARITY_THRESHOLD;
    const indexByCompany = new Map<
      string,
      Array<{ company: string; document: string; line: number; content: string; vec: number[] }>
    >();

    for (const [company, docs] of Object.entries(SAMPLE_COMPANY_POLICIES)) {
      const rows: Array<{
        company: string;
        document: string;
        line: number;
        content: string;
        vec: number[];
      }> = [];
      for (const doc of docs) {
        for (const p of splitPolicyPassages(doc.content)) {
          rows.push({
            company,
            document: doc.title,
            line: p.line,
            content: p.content,
            vec: deterministicTestEmbed(p.content),
          });
        }
      }
      indexByCompany.set(company, rows);
    }

    let answerableTotal = 0;
    let foundInTopThree = 0;
    let abstainTotal = 0;
    let correctAbstentions = 0;

    for (const q of parsed.questions) {
      const qVec = deterministicTestEmbed(q.question);
      const companyRows = indexByCompany.get(q.company) ?? [];
      const top3 = companyRows
        .map((row) => ({ ...row, similarity: cosineSimilarity(qVec, row.vec) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 3)
        .filter((r) => r.similarity >= threshold);

      if (q.expected === "abstain") {
        abstainTotal++;
        if (top3.length === 0) correctAbstentions++;
      } else {
        const expected = q.expected;
        answerableTotal++;
        const hit = top3.some(
          (r) => r.document === expected.document && r.line === expected.line,
        );
        if (hit) foundInTopThree++;
      }
    }

    expect(answerableTotal).toBe(10);
    expect(foundInTopThree).toBe(10);
    expect(abstainTotal).toBe(2);
    expect(correctAbstentions).toBe(2);
  });
});

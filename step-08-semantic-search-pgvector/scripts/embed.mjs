// Embeds and loads sample sales policies + product descriptions for Step 08 (`npm run embed`).
//
// Calls Cloudflare Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions) using `WORKERS_AI_API_TOKEN`
// and `CLOUDFLARE_ACCOUNT_ID` from git-ignored `.dev.vars` (never `CLOUDFLARE_API_TOKEN`, because
// Wrangler reads `CLOUDFLARE_API_TOKEN` for deploys). Set `USE_TEST_EMBEDDER=1` for offline seeding.
//
// Usage:
//   npm run embed -- --org-a=<org_id_1> [--org-b=<org_id_2>] [--db-b=enterprise]

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import {
  deterministicTestEmbed,
  embedWithWorkersAiRest,
  SAMPLE_COMPANY_POLICIES,
  splitPolicyPassages,
} from "./eval-retrieval.mjs";
import { getConfigValue, loadTenantDatabaseTargets } from "./migrate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stepDir = path.resolve(__dirname, "..");

function slugifyTitle(title) {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function formatVector(vec) {
  return `[${vec.map((n) => Number(n).toFixed(6)).join(",")}]`;
}

async function embedBatch(texts) {
  if (texts.length === 0) return [];
  const useTest = (process.env.USE_TEST_EMBEDDER || "").trim().toLowerCase();
  if (useTest === "1" || useTest === "true") {
    return texts.map((t) => deterministicTestEmbed(t));
  }
  const accountId = getConfigValue("CLOUDFLARE_ACCOUNT_ID", stepDir);
  const apiToken = getConfigValue("WORKERS_AI_API_TOKEN", stepDir);
  if (!accountId || !apiToken) {
    throw new Error(
      "Missing CLOUDFLARE_ACCOUNT_ID or WORKERS_AI_API_TOKEN in .dev.vars (or set USE_TEST_EMBEDDER=1 for offline test vectors).",
    );
  }
  return embedWithWorkersAiRest(texts, accountId, apiToken);
}

export async function embedCompanyPoliciesAndProducts(connectionString, orgId, policySetKey) {
  const docs = SAMPLE_COMPANY_POLICIES[policySetKey];
  if (!docs) {
    throw new Error(`Unknown policy set "${policySetKey}".`);
  }

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres embed client error:", err.message);
  });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

    let totalPassages = 0;
    for (const doc of docs) {
      const documentId = slugifyTitle(doc.title);
      const passages = splitPolicyPassages(doc.content);
      const vectors = await embedBatch(passages.map((p) => p.content));

      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, source, updated_at)
         VALUES ($1, $2, $3, 'embed-script', now())
         ON CONFLICT (org_id, document_id)
         DO UPDATE SET title = EXCLUDED.title, source = EXCLUDED.source, updated_at = now()`,
        [orgId, documentId, doc.title],
      );
      await client.query(
        `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
        [orgId, documentId],
      );
      for (let i = 0; i < passages.length; i++) {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [orgId, documentId, passages[i].line, passages[i].content, formatVector(vectors[i])],
        );
        totalPassages++;
      }
    }

    const productsRes = await client.query(
      `SELECT product_id, name, description
       FROM public.products
       WHERE org_id = $1 AND length(trim(description)) > 0
       ORDER BY product_id ASC`,
      [orgId],
    );
    if (productsRes.rows.length > 0) {
      const prodVectors = await embedBatch(
        productsRes.rows.map((r) => `${r.name}. ${r.description}`),
      );
      for (let i = 0; i < productsRes.rows.length; i++) {
        await client.query(
          `UPDATE public.products
           SET description_embedding = $3::vector
           WHERE org_id = $1 AND product_id = $2`,
          [orgId, productsRes.rows[i].product_id, formatVector(prodVectors[i])],
        );
      }
    }

    await client.query("COMMIT");
    return {
      orgId,
      policySetKey,
      documentsLoaded: docs.length,
      passagesEmbedded: totalPassages,
      productsEmbedded: productsRes.rows.length,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const orgA =
    args.find((a) => a.startsWith("--org-a="))?.slice("--org-a=".length) || "org_demo_stockroom";
  const orgB = args.find((a) => a.startsWith("--org-b="))?.slice("--org-b=".length) || "";
  const dbB = args.find((a) => a.startsWith("--db-b="))?.slice("--db-b=".length) || "shared";

  const targets = loadTenantDatabaseTargets(stepDir);
  const sharedTarget = targets.find((t) => t.name === "shared") ?? targets[0];
  const resA = await embedCompanyPoliciesAndProducts(
    sharedTarget.connectionString,
    orgA,
    "acme-distributors",
  );
  console.log("Embedded Company A:", JSON.stringify(resA));

  if (orgB) {
    const targetB = targets.find((t) => t.name === dbB) ?? sharedTarget;
    const resB = await embedCompanyPoliciesAndProducts(
      targetB.connectionString,
      orgB,
      "megaretail-enterprise",
    );
    console.log("Embedded Company B:", JSON.stringify(resB));
  }
}

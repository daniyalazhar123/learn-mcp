// Retrieval evaluation runner for Step 08 (`npm run eval:retrieval`).
//
// Evaluates the 12 questions in `evals/retrieval.json` (6 per company: 5 answered + 1 abstain)
// strictly scoped to each question's company.
//
// Modes:
//   - Default / CI (`USE_TEST_EMBEDDER=1` or when `--live` is not passed): uses the
//     deterministic 1,024-dim test embedder so CI needs no network and no Cloudflare login.
//   - Live Workers AI (`npm run eval:retrieval -- --live`): calls `@cf/baai/bge-m3` via
//     Cloudflare's Workers AI REST API using `WORKERS_AI_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
//     from git-ignored `.dev.vars` or environment variables (never `CLOUDFLARE_API_TOKEN`).
//
// Exits with code 1 if found-in-top-three < 10/10 or correct abstentions < 2/2.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigValue } from "./migrate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stepDir = path.resolve(__dirname, "..");

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;

// Import the TypeScript source modules directly via dynamic strip/eval-free TS-compatible helpers
// by reading the compiled-equivalent pure functions shared with `src/embeddings.ts` and `src/sample-policies.ts`.
// Node 22.6+ supports importing `.ts` files natively with experimental strip-types, or we can load them cleanly:
const SAMPLE_COMPANY_POLICIES = {
  "acme-distributors": [
    {
      title: "Discount Policy",
      content: [
        "1. First-time buyers qualify for at most a 5% introductory promotional discount on their opening order.",
        "2. Repeat wholesale orders of 50 or more cases qualify for up to a 10% volume discount, which is the maximum discount reps may approve.",
        "3. Discontinued clearance items already carry final markdown pricing and cannot be stacked or combined with promotional or volume discounts.",
      ].join("\n"),
    },
    {
      title: "Returns Policy",
      content: [
        "1. Unopened cartons in original sealed packaging may be returned within 30 days of delivery subject to a 10% restocking fee.",
        "2. Opened breakroom pantry consumables and custom-printed shipping labels are final sale and non-refundable.",
        "3. Shipments arriving damaged, crushed, or defective must be reported with carrier photos within 5 business days for a free replacement or full refund.",
      ].join("\n"),
    },
    {
      title: "Credit Terms",
      content: [
        "1. Approved wholesale accounts with a signed purchase order pay on Net 30 invoice terms from the shipment date, while unapproved new buyers must prepay by ACH or card.",
        "2. Past-due invoices accrue a 1.5% monthly late fee and any account more than 15 days overdue is placed on shipping hold until unpaid balances clear.",
      ].join("\n"),
    },
  ],
  "megaretail-enterprise": [
    {
      title: "Discount Policy",
      content: [
        "1. New enterprise retail accounts qualify for up to a 12% onboarding discount during their first 90 days.",
        "2. Annual pallet commitments of 500 or more pallets qualify for up to a 20% volume discount under a signed supply agreement.",
        "3. Closeout and clearance SKUs are ineligible for additional rebates or stacked promotional discounts.",
      ].join("\n"),
    },
    {
      title: "Returns Policy",
      content: [
        "1. Unopened palletized merchandise in sealed wrap may be returned within 60 days of receipt with no restocking fee.",
        "2. Opened cold-chain vaccine thermal liners and unsealed foodservice bags are final sale and cannot be returned.",
        "3. Freight damage or pallet shortages must be noted on the carrier bill of lading with photos within 10 business days for immediate credit.",
      ].join("\n"),
    },
    {
      title: "Credit Terms",
      content: [
        "1. Enterprise accounts pay approved purchase order invoices on Net 60 credit terms via EFT or wire transfer up to a $250,000 credit limit.",
        "2. Invoices more than 30 days past due incur a 1% monthly late interest charge and suspend new credit shipments above the credit limit.",
      ].join("\n"),
    },
  ],
};

const TEST_STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "am", "do", "does", "did", "can", "could", "will", "would", "shall", "should",
  "may", "might", "must", "i", "we", "our", "ours", "me", "my", "you", "your",
  "he", "she", "they", "them", "their", "it", "its", "this", "that", "these", "those",
  "to", "for", "of", "in", "on", "at", "by", "with", "from", "into", "about", "as",
  "if", "or", "and", "but", "not", "no", "so", "than", "too", "very", "just",
  "what", "whats", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "much", "many", "any", "some", "all", "each", "every", "other", "another",
  "get", "gets", "got", "give", "gives", "given", "have", "has", "had", "make", "made",
  "take", "taken", "keep", "keeping", "keeps", "put", "tell", "ask", "need", "needs",
  "want", "wants", "something", "anything", "everything", "nothing",
  "up", "down", "out", "over", "under", "above", "below", "between", "within", "during",
  "before", "after", "more", "most", "least", "less", "only", "also",
  "policy", "policies", "rule", "rules", "company", "companies", "customer", "customers",
  "buyer", "buyers", "account", "accounts", "client", "clients", "order", "orders",
  "item", "items", "product", "products", "goods", "catalog", "stockroom",
  "qualify", "qualifies", "eligible", "receive", "receives", "allow", "allowed",
  "maximum", "max", "limit", "standard", "acme", "megaretail", "gamma", "supply",
  "enterprise", "retail", "wholesale", "office", "per", "year", "annual", "day", "days",
]);

const CONCEPT_GROUPS = [
  { tag: "concept_discount_pricing", terms: ["discount", "promo", "promotional", "rebate", "markdown", "priceoff", "percentoff", "off", "pricing", "concession"] },
  { tag: "concept_new_onboarding", terms: ["firsttime", "first", "newcustomer", "newbuyer", "newaccount", "introductory", "onboarding", "welcome", "initial", "trial"] },
  { tag: "concept_volume_bulk", terms: ["volume", "bulk", "case", "cases", "tier", "repeat", "commitment", "pallet", "quantity", "largeorder"] },
  { tag: "concept_clearance_seasonal", terms: ["clearance", "closeout", "discontinued", "endofline", "stack", "stacking", "combine"] },
  { tag: "concept_return_refund", terms: ["return", "refund", "rma", "restock", "restocking", "sendback", "exchange", "refundable", "nonrefundable"] },
  { tag: "concept_open_unopened", terms: ["open", "opened", "unopened", "sealed", "unsealed", "originalpackaging", "finalsale"] },
  { tag: "concept_damaged_defective", terms: ["damage", "damaged", "defective", "broken", "crushed", "faulty", "shortage", "carrier", "photo", "arrival", "replacement"] },
  { tag: "concept_credit_net_terms", terms: ["credit", "net30", "net45", "net60", "invoice", "payment", "po", "purchaseorder", "due", "pay", "wire", "ach", "prepay"] },
  { tag: "concept_overdue_late_hold", terms: ["overdue", "pastdue", "late", "latefee", "interest", "delinquent", "hold", "suspend", "creditlimit", "unpaid"] },
  { tag: "concept_cold_chain_thermal", terms: ["cold", "coldchain", "cool", "chill", "frozen", "vaccine", "biologic", "pharmaceutical", "perishable", "insulated", "thermal", "liner", "temperature", "refrigerated"] },
  { tag: "concept_coffee_espresso", terms: ["coffee", "espresso", "arabica", "roast", "darkroast", "bean", "wholebean", "grinder", "cafe", "pantry", "breakroom"] },
  { tag: "concept_barcode_scanner", terms: ["barcode", "scanner", "laser", "cordless", "handheld", "reader", "picking", "inventorycount"] },
  { tag: "concept_pallet_wrap_strapping", terms: ["strapping", "banding", "steel", "stretch", "wrap", "film", "pallet", "freight", "truck", "longhaul"] },
  { tag: "concept_boxes_tape_labels", terms: ["corrugated", "cardboard", "shippingbox", "parcel", "adhesive", "shippinglabel", "tape", "acrylic", "carton"] },
];

function stemToken(token) {
  if (/^\d+$/.test(token)) return "";
  let s = token;
  if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ied")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 4 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith("es")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  return s;
}

function fnv1aHash(str, seed = 2166136261) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function addHashedFeature(vec, feature, weight) {
  const h1 = fnv1aHash(feature, 2166136261);
  const h2 = fnv1aHash(feature, 1315423911);
  vec[h1 % EMBEDDING_DIMENSIONS] += ((h1 & 1) === 0 ? 1 : -1) * weight;
  vec[h2 % EMBEDDING_DIMENSIONS] += ((h2 & 1) === 0 ? 1 : -1) * weight * 0.5;
}

export function deterministicTestEmbed(text) {
  const vec = new Array(EMBEDDING_DIMENSIONS).fill(0);
  const normalized = text
    .toLowerCase()
    .replace(/first[\s-]+time/g, "firsttime ")
    .replace(/new[\s-]+(customer|buyer|account)s?/g, "newcustomer ")
    .replace(/purchase[\s-]+orders?/g, "purchaseorder po ")
    .replace(/net[\s-]+(\d+)/g, "net$1 credit invoice ")
    .replace(/cold[\s-]+chain/g, "coldchain cold ")
    .replace(/whole[\s-]+bean/g, "wholebean bean ")
    .replace(/dark[\s-]+roast/g, "darkroast roast ")
    .replace(/final[\s-]+sale/g, "finalsale nonrefundable ")
    .replace(/past[\s-]+due/g, "pastdue overdue ")
    .replace(/late[\s-]+fees?/g, "latefee overdue ");

  const rawTokens = normalized.match(/[a-z0-9%]+/g) ?? [];
  const stems = [];

  for (const tok of rawTokens) {
    if (TEST_STOPWORDS.has(tok)) continue;
    if (tok.endsWith("%")) {
      addHashedFeature(vec, "tok:percentage_number", 0.6);
      addHashedFeature(vec, `tok:${tok}`, 0.5);
      stems.push("discount");
      continue;
    }
    const stemmed = stemToken(tok);
    if (!stemmed || TEST_STOPWORDS.has(stemmed)) continue;
    stems.push(stemmed);
    addHashedFeature(vec, `stem:${stemmed}`, 1.0);
  }

  const rawSet = new Set([...rawTokens, ...stems]);
  for (const group of CONCEPT_GROUPS) {
    let hits = 0;
    for (const term of group.terms) {
      if (rawSet.has(term) || rawSet.has(stemToken(term))) hits++;
    }
    if (hits > 0) {
      addHashedFeature(vec, `concept:${group.tag}`, 2.4 + Math.min(hits, 3) * 0.4);
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) normSq += vec[i] * vec[i];
  if (normSq === 0) {
    addHashedFeature(vec, `raw_fallback:${text.trim().toLowerCase() || "empty"}`, 1.0);
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  return vec.map((v) => v / norm);
}

export function splitPolicyPassages(content) {
  return content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .map((text, idx) => ({ line: idx + 1, content: text }));
}

export function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function embedWithWorkersAiRest(texts, accountId, apiToken) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });
  if (!res.ok) {
    throw new Error(`Workers AI REST request failed with HTTP ${res.status}`);
  }
  const payload = await res.json();
  const vectors = payload?.result?.data;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(`Workers AI returned invalid vector count for ${EMBEDDING_MODEL}`);
  }
  for (let i = 0; i < vectors.length; i++) {
    if (!Array.isArray(vectors[i]) || vectors[i].length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Workers AI vector[${i}] did not have ${EMBEDDING_DIMENSIONS} dimensions`);
    }
  }
  return vectors;
}

export async function runRetrievalEval({ live = false } = {}) {
  const evalFile = path.join(stepDir, "evals", "retrieval.json");
  const evalSpec = JSON.parse(fs.readFileSync(evalFile, "utf8"));
  const threshold = Number(evalSpec.threshold ?? 0.45);

  const accountId = getConfigValue("CLOUDFLARE_ACCOUNT_ID", stepDir);
  const workersAiToken = getConfigValue("WORKERS_AI_API_TOKEN", stepDir);

  if (live && (!accountId || !workersAiToken)) {
    throw new Error(
      "Live Workers AI mode requires CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .dev.vars or environment.",
    );
  }

  const embedBatch = async (texts) => {
    if (live) {
      return embedWithWorkersAiRest(texts, accountId, workersAiToken);
    }
    return texts.map((t) => deterministicTestEmbed(t));
  };

  // Embed all passages per company
  const passagesByCompany = new Map();
  for (const [company, docs] of Object.entries(SAMPLE_COMPANY_POLICIES)) {
    const rawPassages = [];
    for (const doc of docs) {
      for (const p of splitPolicyPassages(doc.content)) {
        rawPassages.push({ company, document: doc.title, line: p.line, content: p.content });
      }
    }
    const vectors = await embedBatch(rawPassages.map((p) => p.content));
    passagesByCompany.set(
      company,
      rawPassages.map((p, idx) => ({ ...p, vec: vectors[idx] })),
    );
  }

  const questionVectors = await embedBatch(evalSpec.questions.map((q) => q.question));

  let answerableTotal = 0;
  let foundInTopThree = 0;
  let abstainTotal = 0;
  let correctAbstentions = 0;
  const details = [];

  for (let i = 0; i < evalSpec.questions.length; i++) {
    const q = evalSpec.questions[i];
    const qVec = questionVectors[i];
    const companyPassages = passagesByCompany.get(q.company) ?? [];

    const top3 = companyPassages
      .map((p) => ({ ...p, similarity: cosineSimilarity(qVec, p.vec) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3)
      .filter((p) => p.similarity >= threshold);

    if (q.expected === "abstain") {
      abstainTotal++;
      const passed = top3.length === 0;
      if (passed) correctAbstentions++;
      details.push({
        id: q.id,
        company: q.company,
        passed,
        expected: "abstain",
        got:
          top3.length === 0
            ? "abstained"
            : `${top3[0].document}#L${top3[0].line} (${top3[0].similarity.toFixed(3)})`,
      });
    } else {
      answerableTotal++;
      const hit = top3.find(
        (p) => p.document === q.expected.document && p.line === q.expected.line,
      );
      const passed = Boolean(hit);
      if (passed) foundInTopThree++;
      details.push({
        id: q.id,
        company: q.company,
        passed,
        expected: `${q.expected.document}#L${q.expected.line}`,
        got:
          top3.length === 0
            ? "abstained"
            : top3
                .map((p) => `${p.document}#L${p.line} (${p.similarity.toFixed(3)})`)
                .join(", "),
      });
    }
  }

  return {
    mode: live ? `Workers AI (${EMBEDDING_MODEL})` : "deterministic-test-embedder",
    threshold,
    answerableTotal,
    foundInTopThree,
    abstainTotal,
    correctAbstentions,
    details,
    passed: foundInTopThree === answerableTotal && correctAbstentions === abstainTotal,
  };
}

export { SAMPLE_COMPANY_POLICIES };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const live = process.argv.includes("--live");
  const report = await runRetrievalEval({ live });

  console.log(`=== Step 08 Retrieval Evaluation (${report.mode}) ===`);
  console.log(`Similarity threshold: ${report.threshold}`);
  for (const row of report.details) {
    console.log(
      `  [${row.passed ? "PASS" : "FAIL"}] ${row.id} (${row.company}): expected=${row.expected} | top3=${row.got}`,
    );
  }
  console.log(
    `\nSummary: found-in-top-three = ${report.foundInTopThree}/${report.answerableTotal}, correct abstentions = ${report.correctAbstentions}/${report.abstainTotal}`,
  );

  if (!report.passed) {
    process.exit(1);
  }
}

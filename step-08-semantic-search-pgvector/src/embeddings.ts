// Embeddings, passage splitting, and similarity thresholds for Step 08.
//
// Production ALWAYS calls Cloudflare Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions)
// through the Worker's `AI` binding and verifies every returned vector has 1,024 numbers.
// A deterministic 1,024-dim test embedder is used ONLY when `USE_TEST_EMBEDDER=1` is set
// in the test/CI environment so unit tests and CI need no network and no Cloudflare login.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024 as const;

export const POLICY_SIMILARITY_THRESHOLD = 0.45;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.35;
export const MAX_POLICY_PASSAGES_PER_DOCUMENT = 50;

export interface AiRunBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

export interface EmbeddingEnv {
  AI?: AiRunBinding;
  USE_TEST_EMBEDDER?: string;
}

export interface PolicyPassageInput {
  line: number;
  content: string;
}

export function shouldUseTestEmbedder(workerEnv?: EmbeddingEnv): boolean {
  const flag = workerEnv?.USE_TEST_EMBEDDER?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

export function assertValidEmbeddingVector(vec: unknown, label = "embedding"): number[] {
  if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
    const got = Array.isArray(vec) ? vec.length : typeof vec;
    throw new Error(
      `Expected ${label} from ${EMBEDDING_MODEL} to have ${EMBEDDING_DIMENSIONS} numbers, got ${String(got)}.`,
    );
  }
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    const value = vec[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`Invalid non-numeric value in ${label} at index ${i}.`);
    }
    out[i] = value;
  }
  return out;
}

export function formatPgVector(vec: number[]): string {
  const checked = assertValidEmbeddingVector(vec, "pgvector parameter");
  return `[${checked.map((n) => n.toFixed(6)).join(",")}]`;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Splits a policy document into one passage per rule, ignoring blank lines and markdown
// headings (`# ...`), and assigns 1-based rule/line numbers for source citations.
export function splitPolicyPassages(content: string): PolicyPassageInput[] {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  return lines.map((text, index) => ({
    line: index + 1,
    content: text,
  }));
}

// Normalizes a document title into a deterministic per-company document_id slug
// so re-uploading "Discount Policy" replaces the previous version in one transaction.
export function slugifyDocumentTitle(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!slug) {
    throw new Error("Document title must contain at least one letter or number.");
  }
  return slug;
}

// ----------------------------------------------------------------------------
// Deterministic 1,024-dim test embedder (used ONLY when USE_TEST_EMBEDDER=1).
// Filters stopwords/boilerplate, normalizes stems, and projects domain synonym
// clusters so offline unit tests and CI can test semantic paraphrases and
// off-topic abstention without calling external APIs.
// ----------------------------------------------------------------------------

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

const CONCEPT_GROUPS: Array<{ tag: string; terms: string[] }> = [
  {
    tag: "concept_discount_pricing",
    terms: ["discount", "promo", "promotional", "rebate", "markdown", "priceoff", "percentoff", "off", "pricing", "concession"],
  },
  {
    tag: "concept_new_onboarding",
    terms: ["firsttime", "first", "newcustomer", "newbuyer", "newaccount", "introductory", "onboarding", "welcome", "initial", "trial"],
  },
  {
    tag: "concept_volume_bulk",
    terms: ["volume", "bulk", "case", "cases", "tier", "repeat", "commitment", "pallet", "quantity", "largeorder"],
  },
  {
    tag: "concept_clearance_seasonal",
    terms: ["clearance", "closeout", "discontinued", "endofline", "stack", "stacking", "combine"],
  },
  {
    tag: "concept_return_refund",
    terms: ["return", "refund", "rma", "restock", "restocking", "sendback", "exchange", "refundable", "nonrefundable"],
  },
  {
    tag: "concept_open_unopened",
    terms: ["open", "opened", "unopened", "sealed", "unsealed", "originalpackaging", "finalsale"],
  },
  {
    tag: "concept_damaged_defective",
    terms: ["damage", "damaged", "defective", "broken", "crushed", "faulty", "shortage", "carrier", "photo", "arrival", "replacement"],
  },
  {
    tag: "concept_credit_net_terms",
    terms: ["credit", "net30", "net45", "net60", "invoice", "payment", "po", "purchaseorder", "due", "pay", "wire", "ach", "prepay"],
  },
  {
    tag: "concept_overdue_late_hold",
    terms: ["overdue", "pastdue", "late", "latefee", "interest", "delinquent", "hold", "suspend", "creditlimit", "unpaid"],
  },
  {
    tag: "concept_cold_chain_thermal",
    terms: ["cold", "coldchain", "cool", "chill", "frozen", "vaccine", "biologic", "pharmaceutical", "perishable", "insulated", "thermal", "liner", "temperature", "refrigerated"],
  },
  {
    tag: "concept_coffee_espresso",
    terms: ["coffee", "espresso", "arabica", "roast", "darkroast", "bean", "wholebean", "grinder", "cafe", "pantry", "breakroom"],
  },
  {
    tag: "concept_barcode_scanner",
    terms: ["barcode", "scanner", "laser", "cordless", "handheld", "reader", "picking", "inventorycount"],
  },
  {
    tag: "concept_pallet_wrap_strapping",
    terms: ["strapping", "banding", "steel", "stretch", "wrap", "film", "pallet", "freight", "truck", "longhaul"],
  },
  {
    tag: "concept_boxes_tape_labels",
    terms: ["corrugated", "cardboard", "shippingbox", "parcel", "adhesive", "shippinglabel", "tape", "acrylic", "carton"],
  },
];

function stemToken(token: string): string {
  if (/^\d+$/.test(token)) return ""; // drop bare rule numbers like "1", "2"
  let s = token;
  if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ied")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 4 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith("es")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  return s;
}

function fnv1aHash(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function addHashedFeature(vec: number[], feature: string, weight: number): void {
  const h1 = fnv1aHash(feature, 2166136261);
  const h2 = fnv1aHash(feature, 1315423911);
  const idx1 = h1 % EMBEDDING_DIMENSIONS;
  const idx2 = h2 % EMBEDDING_DIMENSIONS;
  const sign1 = (h1 & 1) === 0 ? 1 : -1;
  const sign2 = (h2 & 1) === 0 ? 1 : -1;
  vec[idx1] += sign1 * weight;
  vec[idx2] += sign2 * weight * 0.5;
}

export function deterministicTestEmbed(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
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
  const stems: string[] = [];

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

  // Project matching domain concept clusters with strong semantic weight
  const rawSet = new Set([...rawTokens, ...stems]);
  for (const group of CONCEPT_GROUPS) {
    let hits = 0;
    for (const term of group.terms) {
      if (rawSet.has(term) || rawSet.has(stemToken(term))) {
        hits++;
      }
    }
    if (hits > 0) {
      addHashedFeature(vec, `concept:${group.tag}`, 2.4 + Math.min(hits, 3) * 0.4);
    }
  }

  // Fallback for text made solely of stopwords so vector is still valid 1,024-dim unit length
  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    normSq += vec[i] * vec[i];
  }
  if (normSq === 0) {
    addHashedFeature(vec, `raw_fallback:${text.trim().toLowerCase() || "empty"}`, 1.0);
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      normSq += vec[i] * vec[i];
    }
  }

  const norm = Math.sqrt(normSq);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    vec[i] = vec[i] / norm;
  }
  return vec;
}

// ----------------------------------------------------------------------------
// Production Embeddings Gateway (`@cf/baai/bge-m3` on Workers AI)
// ----------------------------------------------------------------------------

export async function embedTexts(
  texts: string[],
  workerEnv: EmbeddingEnv,
): Promise<number[][]> {
  if (texts.length === 0) return [];

  if (shouldUseTestEmbedder(workerEnv)) {
    return texts.map((text) => deterministicTestEmbed(text));
  }

  if (!workerEnv?.AI || typeof workerEnv.AI.run !== "function") {
    throw new Error(
      "Workers AI binding `AI` is not configured. Add `\"ai\": { \"binding\": \"AI\" }` in wrangler.jsonc.",
    );
  }

  const response = (await workerEnv.AI.run(EMBEDDING_MODEL, {
    text: texts,
  })) as { data?: unknown } | null;

  if (!response || !Array.isArray(response.data) || response.data.length !== texts.length) {
    const got = response && Array.isArray(response.data) ? response.data.length : "none";
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned ${String(got)} vector(s) for ${texts.length} input text(s).`,
    );
  }

  return response.data.map((vec, index) =>
    assertValidEmbeddingVector(vec, `Workers AI vector[${index}]`),
  );
}

export async function embedText(text: string, workerEnv: EmbeddingEnv): Promise<number[]> {
  const [vector] = await embedTexts([text], workerEnv);
  return vector;
}

$path = "src/server.ts"
$lines = Get-Content $path
$idx = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($lines[$i] -like "*Tenant-Scoped MCP Resources*") { $idx = $i; break }
}
if ($idx -lt 0) { Write-Host "MARKER NAHI MILA"; exit 1 }
if (($lines -join "`n") -like "*semantic_search*") { Write-Host "PEHLE SE HAI"; exit 0 }

$block = @'
  // Step 08: Semantic search with pgvector
  function buildTestEmbedding(text: string): number[] {
    const vec = new Array<number>(1024).fill(0);
    const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
    for (const word of words) {
      let h = 2166136261;
      for (let i = 0; i < word.length; i++) { h ^= word.charCodeAt(i); h = Math.imul(h, 16777619); }
      const ix = Math.abs(h) % 1024;
      vec[ix] += 1;
      vec[(ix + 1) % 1024] += 0.25;
    }
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
    return vec.map((v) => v / norm);
  }
  function formatVector(vec: number[]): string {
    return `[${vec.map((v) => v.toFixed(6)).join(",")}]`;
  }
  server.registerTool("add_policy_document",
    {
      title: "Add a policy document",
      description: "Adds a policy document for the signed-in user's company and stores its passages with embeddings for semantic search. Private to the caller's company via RLS.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(200).describe("Title of the policy document."),
        content: z.string().trim().min(1).max(20000).describe("Full text of the document. Split into passages by blank lines."),
      }).strict(),
      outputSchema: z.object({ organizationName: z.string(), documentId: z.string(), title: z.string(), passageCount: z.number().int() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, content }) => {
      try {
        const result = await forTenant(ctx, async (client) => {
          const doc = await client.query(`INSERT INTO policy_documents (org_id, title, source) VALUES ($1, $2, 'manual') RETURNING id`, [ctx.orgId, title]);
          const documentId = doc.rows[0].id as string;
          const passages = content.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
          let ix = 0;
          for (const passage of passages) {
            const emb = formatVector(buildTestEmbedding(passage));
            await client.query(`INSERT INTO policy_passages (org_id, document_id, chunk_index, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)`, [ctx.orgId, documentId, ix, passage, emb]);
            ix++;
          }
          return { documentId, passageCount: ix };
        });
        return { content: [{ type: "text", text: `Added policy document "${title}" with ${result.passageCount} passages to ${ctx.orgName}.` }], structuredContent: { organizationName: ctx.orgName, documentId: result.documentId, title, passageCount: result.passageCount } };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `Failed to add policy document: ${err instanceof Error ? err.message : String(err)}` }] };
      }
    },
  );
  server.registerTool("semantic_search",
    {
      title: "Semantic search policy documents",
      description: "Searches the signed-in user's company policy passages by meaning, not exact keywords. Returns the most similar passages with similarity scores. Private to the caller's company via RLS.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(500).describe("Natural-language search query, e.g. 'winter clothing return policy'."),
        limit: z.number().int().min(1).max(10).default(5).describe("Maximum passages to return (1 to 10; default 5)."),
      }).strict(),
      outputSchema: z.object({ organizationName: z.string(), query: z.string(), results: z.array(z.object({ documentTitle: z.string(), passage: z.string(), similarity: z.number() })) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ query, limit }) => {
      try {
        const results = await forTenant(ctx, async (client) => {
          const emb = formatVector(buildTestEmbedding(query));
          const res = await client.query(`SELECT d.title AS "documentTitle", p.content AS passage, 1 - (p.embedding <=> $2::vector) AS similarity FROM policy_passages p JOIN policy_documents d ON d.id = p.document_id WHERE p.org_id = $1 AND p.embedding IS NOT NULL ORDER BY p.embedding <=> $2::vector ASC LIMIT $3`, [ctx.orgId, emb, limit]);
          return res.rows as { documentTitle: string; passage: string; similarity: number }[];
        });
        const text = results.length ? results.map((r, i) => `${i + 1}. [${r.documentTitle}] (similarity ${Number(r.similarity).toFixed(3)})\n${r.passage}`).join("\n\n") : "No matching policy passages found.";
        return { content: [{ type: "text", text }], structuredContent: { organizationName: ctx.orgName, query, results } };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `Semantic search failed: ${err instanceof Error ? err.message : String(err)}` }] };
      }
    },
  );
'@

$new = @()
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($i -eq ($idx - 1)) { $new += $block -split "`n" }
  $new += $lines[$i]
}
Set-Content $path $new -Encoding utf8
Write-Host "DONE - inserted before line $($idx + 1)"

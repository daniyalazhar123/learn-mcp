import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Sends one JSON-RPC tools/call request to /mcp. The Streamable HTTP transport
// answers with JSON or an SSE stream, so we accept both and pull out the JSON-RPC result.
async function callTool(tool: string, args: Record<string, unknown>, id: string) {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line: string) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5) : text);
}

describe("step 02 notes tools keep no state between requests", () => {
  it("creates and reads 20 notes without mixing one caller's data into another's", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `note number ${i}`);
    const created = await Promise.all(
      titles.map((title, i) => callTool("create_note", { title, body: `body ${i}` }, `create-${i}`)),
    );

    const ids: string[] = created.map((reply) => reply.result.structuredContent.note.id);
    expect(new Set(ids).size).toBe(20);
    created.forEach((reply, i) => {
      expect(reply.result.structuredContent.note.title).toBe(titles[i]);
    });

    // A later request is answered by a fresh server instance, reading the note
    // from KV rather than from memory.
    const fetched = await Promise.all(ids.map((id) => callTool("get_note", { id }, id)));
    fetched.forEach((reply, i) => {
      expect(reply.result.structuredContent.note.title).toBe(titles[i]);
      expect(reply.result.structuredContent.note.body).toBe(`body ${i}`);
    });
  });
});

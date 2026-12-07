import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Sends one JSON-RPC tools/call request to /mcp. The Streamable HTTP transport
// answers with JSON or an SSE stream, so we accept both and pull out the JSON-RPC result.
async function callGreet(name: string) {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: { name: "greet", arguments: { name } },
    }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line: string) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5) : text);
}

describe("step 01 server keeps no state between requests", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `person-${i}`);
    const replies = await Promise.all(names.map(callGreet));

    replies.forEach((reply, i) => {
      expect(reply.result.structuredContent.message).toContain(names[i]);
      // Each reply mentions only its own name, not a neighbour's.
      // Match whole names only, so "person-1" does not match "person-10".
      const message: string = reply.result.structuredContent.message;
      const greeted = message.match(/Hello, (\S+?)!/)?.[1];
      expect(greeted).toBe(names[i]);
    });
  });
});

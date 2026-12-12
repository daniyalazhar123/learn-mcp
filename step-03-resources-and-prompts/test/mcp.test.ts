import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
} from "@modelcontextprotocol/server";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { mcp } from "../src/index";

// Sends one JSON-RPC request to /mcp. The Streamable HTTP transport answers
// with JSON or an SSE stream, so we accept both and pull out the JSON-RPC body.
async function callMcp(method: string, params: Record<string, unknown> | undefined, id: string) {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line: string) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5) : text);
}

function callTool(tool: string, args: Record<string, unknown>, id: string) {
  return callMcp("tools/call", { name: tool, arguments: args }, id);
}

// Reads parsed JSON-RPC messages one by one from an open SSE response stream.
function createSseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const queue: unknown[] = [];

  async function nextMessage(): Promise<Record<string, unknown>> {
    while (queue.length === 0) {
      const { value, done } = await reader.read();
      if (done) {
        throw new Error("SSE stream closed before expected message arrived");
      }
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLine = frame
          .split("\n")
          .find((line) => line.startsWith("data:"));
        if (dataLine) {
          queue.push(JSON.parse(dataLine.slice(5).trim()));
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    return queue.shift() as Record<string, unknown>;
  }

  return {
    nextMessage,
    close: () => reader.cancel(),
  };
}

describe("step 03 HTTP routing and discovery", () => {
  it("returns 404 for routes other than /mcp", async () => {
    const response = await SELF.fetch("https://example.com/");
    expect(response.status).toBe(404);
  });

  it("advertises tools, resources (with listChanged), and prompts via server/discover", async () => {
    const response = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "discover-1",
        method: "server/discover",
        params: {
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    const dataLine = text.split("\n").find((line: string) => line.startsWith("data:"));
    const reply = JSON.parse(dataLine ? dataLine.slice(5) : text);

    expect(reply.result._meta[SERVER_INFO_META_KEY].name).toBe("learn-mcp-step-03");
    expect(reply.result.capabilities.tools).toBeDefined();
    expect(reply.result.capabilities.resources?.listChanged).toBe(true);
    expect(reply.result.capabilities.prompts).toBeDefined();
  });
});

describe("step 03 notes tools keep no state between requests", () => {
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

  it("supports limit, ordering, and recoverable errors on missing notes", async () => {
    const before = await callTool("list_notes", { limit: 50, order: "newest" }, "list-before");
    const beforeTotal: number = before.result.structuredContent.total;

    await callTool("create_note", { title: "First note", body: "One" }, "ord-1");
    await callTool("create_note", { title: "Second note", body: "Two" }, "ord-2");
    await callTool("create_note", { title: "Third note", body: "Three" }, "ord-3");

    const expectedTotal = beforeTotal + 3;
    const truncated = await callTool("list_notes", { limit: 2, order: "newest" }, "list-trunc");
    expect(truncated.result.structuredContent.notes).toHaveLength(2);
    expect(truncated.result.structuredContent.total).toBe(expectedTotal);
    expect(truncated.result.structuredContent.truncated).toBe(true);

    const oldest = await callTool(
      "list_notes",
      { limit: Math.min(50, expectedTotal), order: "oldest" },
      "list-old",
    );
    const newest = await callTool(
      "list_notes",
      { limit: Math.min(50, expectedTotal), order: "newest" },
      "list-new",
    );
    expect(oldest.result.structuredContent.notes.map((n: { id: string }) => n.id)).toEqual(
      newest.result.structuredContent.notes.map((n: { id: string }) => n.id).reverse(),
    );

    const missingGet = await callTool(
      "get_note",
      { id: "note_0000000000000000" },
      "missing-get",
    );
    expect(missingGet.result.isError).toBe(true);
    expect(missingGet.result.content[0].text).toMatch(/not found/i);

    const missingDelete = await callTool(
      "delete_note",
      { id: "note_0000000000000000" },
      "missing-delete",
    );
    expect(missingDelete.result.isError).toBe(true);
    expect(missingDelete.result.content[0].text).toMatch(/not found/i);
  });
});

describe("step 03 note resources", () => {
  it("exposes the note://{id} resource template, lists notes, and reads note text", async () => {
    const templatesReply = await callMcp("resources/templates/list", {}, "templates-1");
    expect(templatesReply.result.resourceTemplates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "note",
          uriTemplate: "note://{id}",
          mimeType: "text/plain",
        }),
      ]),
    );

    const created = await callTool(
      "create_note",
      { title: "Acme renewal", body: "Wants 15 seats starting next quarter." },
      "res-create-1",
    );
    const noteId: string = created.result.structuredContent.note.id;
    const expectedUri = `note://${noteId}`;

    const listed = await callMcp("resources/list", {}, "res-list-1");
    expect(listed.result.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri: expectedUri,
          name: "Acme renewal",
          mimeType: "text/plain",
        }),
      ]),
    );

    const read = await callMcp("resources/read", { uri: expectedUri }, "res-read-1");
    expect(read.result.contents).toEqual([
      {
        uri: expectedUri,
        mimeType: "text/plain",
        text: "Acme renewal\n\nWants 15 seats starting next quarter.",
      },
    ]);

    await callTool("delete_note", { id: noteId }, "res-delete-1");

    const listedAfterDelete = await callMcp("resources/list", {}, "res-list-2");
    expect(
      listedAfterDelete.result.resources.some((r: { uri: string }) => r.uri === expectedUri),
    ).toBe(false);
  });

  it("returns just the title when reading a title-only note resource", async () => {
    const created = await callTool("create_note", { title: "Quick reminder" }, "res-title-only");
    const noteId: string = created.result.structuredContent.note.id;
    const uri = `note://${noteId}`;

    const read = await callMcp("resources/read", { uri }, "res-read-title-only");
    expect(read.result.contents).toEqual([
      {
        uri,
        mimeType: "text/plain",
        text: "Quick reminder",
      },
    ]);
  });

  it("returns an error when reading a missing or malformed note resource", async () => {
    const missing = await callMcp(
      "resources/read",
      { uri: "note://note_0000000000000000" },
      "res-read-missing",
    );
    expect(missing.error).toBeDefined();
    expect(missing.error.message).toMatch(/not found/i);

    const malformed = await callMcp(
      "resources/read",
      { uri: "note://not-a-valid-id" },
      "res-read-malformed",
    );
    expect(malformed.error).toBeDefined();
    expect(malformed.error.message).toMatch(/not found/i);
  });
});

describe("step 03 summarize_notes prompt", () => {
  it("lists summarize_notes with an optional tag argument and builds messages with or without tag", async () => {
    const listed = await callMcp("prompts/list", {}, "prompts-list-1");
    expect(listed.result.prompts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "summarize_notes",
          arguments: expect.arrayContaining([
            expect.objectContaining({
              name: "tag",
              required: false,
            }),
          ]),
        }),
      ]),
    );

    const allNotesPrompt = await callMcp(
      "prompts/get",
      { name: "summarize_notes" },
      "prompts-get-all",
    );
    expect(allNotesPrompt.result.messages).toHaveLength(1);
    expect(allNotesPrompt.result.messages[0].role).toBe("user");
    expect(allNotesPrompt.result.messages[0].content.text).toContain("note://");
    expect(allNotesPrompt.result.messages[0].content.text).toContain("list_notes");

    const taggedPrompt = await callMcp(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "renewals" } },
      "prompts-get-tag",
    );
    expect(taggedPrompt.result.messages).toHaveLength(1);
    expect(taggedPrompt.result.messages[0].content.text).toContain("renewals");
    expect(taggedPrompt.result.messages[0].content.text).toContain("note://");
    expect(taggedPrompt.result.messages[0].content.text).toContain("list_notes");

    const blankTagPrompt = await callMcp(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "   " } },
      "prompts-get-blank",
    );
    expect(blankTagPrompt.result.messages).toHaveLength(1);
    expect(blankTagPrompt.result.messages[0].content.text).toContain("all recent notes");

    const overlongTagPrompt = await callMcp(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "a".repeat(61) } },
      "prompts-get-too-long",
    );
    expect(overlongTagPrompt.error).toBeDefined();
  });
});

describe("step 03 resource list-changed notifications", () => {
  it("emits notifications/resources/list_changed when notes are created and deleted", async () => {
    // Call mcp.fetch directly inside the test's single Workers I/O context so the
    // open subscriptions/listen SSE stream and the mutating tool calls share one
    // request context (SELF.fetch isolates each request's I/O streams in workerd).
    const listenResponse = await mcp.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "subscriptions/listen",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "listen-1",
          method: "subscriptions/listen",
          params: {
            notifications: { resourcesListChanged: true },
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_CAPABILITIES_META_KEY]: {},
            },
          },
        }),
      }),
    );

    expect(listenResponse.status).toBe(200);
    expect(listenResponse.headers.get("content-type")).toContain("text/event-stream");
    expect(listenResponse.body).not.toBeNull();

    const callToolDirect = async (tool: string, args: Record<string, unknown>, id: string) => {
      const response = await mcp.fetch(
        new Request("https://example.com/mcp", {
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
        }),
      );
      const text = await response.text();
      const dataLine = text.split("\n").find((line: string) => line.startsWith("data:"));
      return JSON.parse(dataLine ? dataLine.slice(5) : text);
    };

    const sse = createSseReader(listenResponse.body!);
    try {
      const ack = await sse.nextMessage();
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");
      expect((ack.params as { notifications?: { resourcesListChanged?: boolean } }).notifications)
        .toEqual({ resourcesListChanged: true });

      const created = await callToolDirect(
        "create_note",
        { title: "Notify test", body: "Triggers list_changed" },
        "notify-create-1",
      );
      const noteId: string = created.result.structuredContent.note.id;

      const afterCreate = await sse.nextMessage();
      expect(afterCreate.method).toBe("notifications/resources/list_changed");

      await callToolDirect("delete_note", { id: noteId }, "notify-delete-1");

      const afterDelete = await sse.nextMessage();
      expect(afterDelete.method).toBe("notifications/resources/list_changed");
    } finally {
      await sse.close();
    }
  });
});

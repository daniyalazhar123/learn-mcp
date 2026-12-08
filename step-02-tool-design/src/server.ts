import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, not in the Worker's memory: Cloudflare may run many
// copies of this Worker, and any copy must answer a later call the same way.
// Every key starts with "note:" so list_notes can find exactly the notes.
const NOTE_PREFIX = "note:";

const noteIdSchema = z
  .string()
  .regex(/^note_[a-z0-9]{12,32}$/)
  .describe("The note's id, as returned by list_notes or create_note (for example note_3f2a...).");

const noteSchema = z.object({
  id: noteIdSchema,
  title: z.string(),
  body: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

type Note = z.infer<typeof noteSchema>;

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

function newNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "")}`;
}

// Returns null for a missing note and for a stored value that no longer matches
// the schema, so a corrupt row can't crash a request.
async function readNote(id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(noteKey(id), "json");
  const parsed = noteSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function listAllNotes(): Promise<Note[]> {
  const listed = await env.NOTES.list({ prefix: NOTE_PREFIX });
  const raws = await Promise.all(listed.keys.map((key) => env.NOTES.get(key.name, "json")));
  return raws.flatMap((raw) => {
    const parsed = noteSchema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
}

// Newest first, with the id as a stable tie-breaker for notes created in the
// same millisecond.
function byNewest(a: Note, b: Note): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

function noteSummary(note: Note): string {
  return `${note.id} — ${note.title} (updated ${note.updatedAt})`;
}

export function buildServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.1.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists the account's notes, newest first by default. Returns each note's id, title, body and timestamps. Use it when the user asks to see their notes, or when you need a note's id for get_note or delete_note.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of notes to return. Hard cap is 50."),
        order: z
          .enum(["newest", "oldest"])
          .default("newest")
          .describe("Sort by creation time: newest first (default) or oldest first."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSchema),
        total: z.number().int(),
        truncated: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ limit, order }) => {
      const all = await listAllNotes();
      all.sort(byNewest);
      if (order === "oldest") all.reverse();

      const notes = all.slice(0, limit);
      const truncated = all.length > notes.length;
      const text =
        notes.length === 0
          ? "There are no notes yet."
          : `Showing ${notes.length} of ${all.length} note(s):\n` +
            notes.map((note) => `- ${noteSummary(note)}`).join("\n") +
            (truncated ? `\n(${all.length - notes.length} more not shown; raise limit or narrow the request.)` : "");

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, total: all.length, truncated },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one note",
      description:
        "Fetches a single note by its id, including the full body. Use it when the user names or has selected a specific note; if you only know its title, call list_notes first to find the id.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ id }) => {
      const note = await readNote(id);
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note ${id} was not found. Call list_notes to see the notes that exist.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `${note.title}\n${note.body}\n(id: ${note.id}, updated ${note.updatedAt})`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Creates a new note with a title and optional body, and returns the new note including its id. Use it when the user asks to save, add or write down a note. It always creates a new note; it never edits an existing one.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("A short title for the note, 1 to 120 characters."),
        body: z
          .string()
          .trim()
          .max(5000)
          .default("")
          .describe("The note's text, up to 5000 characters. May be empty for a title-only note."),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, body }) => {
      const now = new Date().toISOString();
      const note: Note = { id: newNoteId(), title, body, createdAt: now, updatedAt: now };
      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));

      return {
        content: [{ type: "text", text: `Created note ${note.id}: ${note.title}` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one note by its id. Use it when the user asks to remove or delete a specific note; if you only know its title, call list_notes first to find the id. This cannot be undone.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const note = await readNote(id);
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note ${id} was not found, so nothing was deleted. Call list_notes to see the notes that exist.`,
            },
          ],
        };
      }
      await env.NOTES.delete(noteKey(id));
      return {
        content: [{ type: "text", text: `Deleted note ${id} (${note.title}).` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}

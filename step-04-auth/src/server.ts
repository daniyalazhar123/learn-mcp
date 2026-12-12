import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Verified identity resolved on every /mcp request from the OAuth JWT plus a
// live membership lookup in D1. Tools never accept userId or orgId as input.
export interface CallerContext {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
  userName: string;
}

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

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

type Note = z.infer<typeof noteSchema>;
type CompanyMember = z.infer<typeof companyMemberSchema>;

// Every KV key is prefixed with the verified company and user IDs so one user
// can never list, read or delete another user's or another company's notes.
export function userNotePrefix(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}:note:`;
}

export function userNoteKey(orgId: string, userId: string, noteId: string): string {
  return `${userNotePrefix(orgId, userId)}${noteId}`;
}

export function isCompanyAdmin(role: string): boolean {
  return role
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .some((part) => part === "admin" || part === "owner");
}

function newNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "")}`;
}

// Returns null for a missing note and for a stored value that no longer matches
// the schema, so a corrupt row can't crash a request.
async function readNote(caller: CallerContext, id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(userNoteKey(caller.orgId, caller.userId, id), "json");
  const parsed = noteSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function listCallerNotes(caller: CallerContext): Promise<Note[]> {
  const prefix = userNotePrefix(caller.orgId, caller.userId);
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.NOTES.list({ prefix, cursor });
    for (const key of listed.keys) keys.push(key.name);
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);

  const raws = await Promise.all(keys.map((name) => env.NOTES.get(name, "json")));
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

function noteUri(id: string): string {
  return `note://${id}`;
}

function noteSummary(note: Note): string {
  return `${note.id} — ${note.title} (updated ${note.updatedAt})`;
}

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
}

function formatIsoTimestamp(value: string | number): string {
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export function buildServer(caller: CallerContext, notify?: ServerNotifier): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "0.1.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List my notes",
      description:
        "Lists the signed-in user's own notes in their current company, newest first by default. Returns each note's id, title, body and timestamps. Use it when the user asks to see their notes, or when you need a note's id for get_note or delete_note.",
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
      const all = await listCallerNotes(caller);
      all.sort(byNewest);
      if (order === "oldest") all.reverse();

      const notes = all.slice(0, limit);
      const truncated = all.length > notes.length;
      const text =
        notes.length === 0
          ? "You have no notes yet."
          : `Showing ${notes.length} of ${all.length} note(s):\n` +
            notes.map((note) => `- ${noteSummary(note)}`).join("\n") +
            (truncated
              ? `\n(${all.length - notes.length} more not shown; raise limit or narrow the request.)`
              : "");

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
        "Fetches a single note owned by the signed-in user by its id, including the full body. Use it when the user names or has selected a specific note; if you only know its title, call list_notes first to find the id.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ id }) => {
      const note = await readNote(caller, id);
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note ${id} was not found. Call list_notes to see your notes.`,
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
        "Creates a new private note for the signed-in user in their current company with a title and optional body, and returns the new note including its id. Always creates a new note; never edits an existing one.",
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
      await env.NOTES.put(userNoteKey(caller.orgId, caller.userId, note.id), JSON.stringify(note));
      notify?.resourcesChanged();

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
        "Permanently deletes one note owned by the signed-in user by its id. Use it when the user asks to remove or delete a specific note; if you only know its title, call list_notes first to find the id. This cannot be undone.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const note = await readNote(caller, id);
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note ${id} was not found, so nothing was deleted. Call list_notes to see your notes.`,
            },
          ],
        };
      }
      await env.NOTES.delete(userNoteKey(caller.orgId, caller.userId, id));
      notify?.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id} (${note.title}).` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  // Admin-only tool: demonstrates server-side role enforcement using the live
  // membership role looked up in D1 on this request.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "Lists all members and their roles in the signed-in user's current company. Restricted to company admins; regular members receive a 403 Forbidden error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        organizationId: z.string(),
        organizationName: z.string(),
        members: z.array(companyMemberSchema),
        total: z.number().int(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      if (!isCompanyAdmin(caller.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: only company admins can list company members. Your current role in ${caller.orgName} is "${caller.role}".`,
            },
          ],
        };
      }

      const result = await env.AUTH_DB.prepare(
        `SELECT m."userId" AS userId, u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS createdAt
         FROM "member" m
         INNER JOIN "user" u ON u."id" = m."userId"
         WHERE m."organizationId" = ?
         ORDER BY m."createdAt" ASC, m."userId" ASC`,
      )
        .bind(caller.orgId)
        .all<MemberRow>();

      const members: CompanyMember[] = (result.results ?? []).map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        role: row.role,
        joinedAt: formatIsoTimestamp(row.createdAt),
      }));

      const text =
        members.length === 0
          ? `No members found in ${caller.orgName}.`
          : `Members of ${caller.orgName} (${members.length}):\n` +
            members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          members,
          total: members.length,
        },
      };
    },
  );

  // Resource template: exposes only the signed-in user's own notes at note://{id}.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listCallerNotes(caller);
        notes.sort(byNewest);
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `Note ${note.id} (updated ${note.updatedAt})`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Personal note",
      description: "Read one of the signed-in user's notes as plain text by its id.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const parsedId = noteIdSchema.safeParse(variables.id);
      const note = parsedId.success ? await readNote(caller, parsedId.data) : null;
      if (!note) {
        const displayId = typeof variables.id === "string" && variables.id ? variables.id : uri.href;
        throw new ResourceNotFoundError(uri.href, `Note ${displayId} was not found.`);
      }
      const text = note.body ? `${note.title}\n\n${note.body}` : note.title;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text,
          },
        ],
      };
    },
  );

  // Prompt: summarizes the signed-in user's notes using attached resources and tools.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Prepare a concise summary of the signed-in user's notes, optionally focused on a specific tag or topic.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .max(60)
          .optional()
          .describe(
            "Optional tag or topic to focus the summary on, up to 60 characters (for example, renewals or pricing).",
          ),
      }),
    },
    ({ tag }) => {
      const topic = tag?.trim() || undefined;
      const scope = topic
        ? `focusing on notes tagged or related to "${topic}"`
        : "covering all recent notes";

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Summarize my notes in ${caller.orgName}, ${scope}. ` +
                "Use any notes already attached as note:// resources first, and call list_notes (and get_note for any note whose full body you need) so you don't miss anything. " +
                "Organize the summary into key updates, open questions, and next steps, citing each note's title and id. " +
                (topic
                  ? `If no notes match "${topic}", say so clearly instead of guessing.`
                  : "If there are no notes yet, say so clearly."),
            },
          },
        ],
      };
    },
  );

  return server;
}

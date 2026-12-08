https://learn-mcp-step-02.smartydaniazhar234.workers.dev/mcp

# Step 02 — Designing Good Tools: Notes

The step 1 demo server is refactored into a notes toolset: `list_notes`, `get_note`, `create_note` and `delete_note`. Notes are stored in Cloudflare Workers KV (bound as `NOTES`), not in the Worker's memory, and each tool returns structured content alongside a short text summary with annotations (`readOnlyHint` on the read tools, `destructiveHint` on `delete_note`).

## Run, test and deploy

Run these from inside `step-02-tool-design/`:

```bash
npm install
npm run dev
npm test
npm run deploy
```

The Worker is named `learn-mcp-step-02` and deploys to `https://learn-mcp-step-02.smartydaniazhar234.workers.dev`. Only `/mcp` is served.

## Resources

- **KV namespace — verified.** The namespace `learn-mcp-step-02-notes` was created and bound as `NOTES` in `wrangler.jsonc`, and confirmed with `npx wrangler kv namespace list`. Notes survive between requests and across Worker copies because they live in KV, not in memory.

## Manual test results (honest record)

### MCP Inspector (local `/mcp`)

- **`create_note` — PASS.** Created a note and returned it with its new id.
- **`get_note` — PASS.** Read the note back by id; data matched.
- **`list_notes` — PASS.** Returned the notes that exist.
- **`delete_note` — PASS.** Deleted the note; a following `get_note` no longer found it.
- **Invalid id — PASS.** Calling `get_note` with an id that does not exist returned a clear, recoverable "note not found" error rather than throwing.

### Deploy

- **PASS.** `npm run deploy` uploaded the Worker and a live `tools/list` request to the `/mcp` URL returned HTTP 200 with the four notes tools.

### Claude (five prompts) — PASS

1. Create a note — created `note_55d7…`.
2. List notes — returned the 2 notes.
3. Get the note — PASS, returned `note_55d7…`.
4. Delete the note — PASS.
5. List again — 1 note left, as expected.

Claude chose the right notes tool on every prompt. One cosmetic quirk: Claude showed an extra dump of the raw tool output alongside its reply (not a server problem, just how the client displayed it).

### ChatGPT (five prompts) — PASS

1. Create a note — created `note_f78c…`.
2. List notes — PASS; the data was correct but the list formatting was garbled.
3. Get the note — PASS, returned `note_f78c…`.
4. Delete the note — PASS, returned `deleted: true`.
5. List again — 0 notes, as expected.

ChatGPT chose the right tool on every prompt. Two cosmetic quirks: the list reply was formatted garbled in the chat (the underlying data was correct), so this is a client rendering difference, not a server error.

## Screenshots

Saved in images/ inside this step folder:

![Claude choosing the right notes tool](images/claude.png)

![ChatGPT choosing the right notes tool](images/chatgpt.png)

## Reflection

What I learned: the model never reads my code; it picks a tool from its name, description and input schema alone, so those three things are the real interface, and a tight schema plus a clear description is what makes it call the right tool every time.

What was hard and how I got past it: connecting the notes to KV so they survive across requests was the tricky part (memory-based storage would vanish between calls), and both clients added cosmetic noise (Claude dumped raw tool output, ChatGPT garbled the list); checking the underlying data confirmed the server was correct and the differences were in the clients.

What I will learn next on my own: how resources and prompts work as the other two MCP primitives, and how each client renders them.

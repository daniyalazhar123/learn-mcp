# Step 04: Adding Authorization with Better Auth and D1

- **Live `/mcp` URL:** `https://learn-mcp-step-04.smartydaniazhar234.workers.dev/mcp`
- **Project defence video:** *(add your unlisted/shared defence video link here before tagging `step-04-done`)*

## Done when

Done when `learn-mcp-step-04` protects `/mcp` with Better Auth OAuth 2.1 + D1 (`@better-auth/mcp`, `@better-auth/cimd`, `jwt()`, `organization()`), creates a personal company (`admin` role) on first sign-up/sign-in, scopes every note in Workers KV to `org:<orgId>:user:<userId>:note:<noteId>` from the verified token and live D1 membership lookup, enforces admin-only access on `list_company_members`, passes every automated test within Vitest's default timeout without masking hangs or slowdowns, and works end to end in Claude and ChatGPT.

## Brief (Panaversity AI Method)

- **Outcome:** A remote MCP server in `step-04-auth/src/index.ts` and `step-04-auth/src/server.ts` with Better Auth OAuth 2.1, Cloudflare D1 auth storage, RFC 9728 + RFC 8414 discovery metadata, CIMD (preferred, `mcp-2026-07-28`) + DCR (fallback), per-company and per-user note isolation in Workers KV, an admin-only `list_company_members` tool, and a complete Vitest suite in `step-04-auth/test/`.
- **Context:** Stockroom sells to companies, not individuals. Each customer company's staff must sign in and see only their own notes, admins need more rights than members, and later steps build multi-tenant business data and SSO on top of this identity layer. Authoritative rules: `AGENTS.md`, `step-04-auth/README.md`, and the MCP `2026-07-28` specification.
- **Format:** Code in `src/index.ts` and `src/server.ts`, D1 SQL migration in `migrations/`, tests in `test/`, `.dev.vars.example` (never `.dev.vars`), and deployment instructions for the learner to review and commit by hand.
- **Constraints:**
  - Do not edit bootcamp-owned files (`README.md`, `AGENTS.md`, `SUBMITTING.md`, `.claude/skills/`).
  - Never commit or push; never commit secrets or `.dev.vars`.
  - Do not increase Vitest's default timeout to hide slowness or hangs — find and fix the real root cause of the 5-second timeout in the auth-backed tests.
  - Read `userId` and `orgId` only from the verified OAuth JWT (never from tool/resource/prompt arguments), and re-check membership and role in D1 on every `/mcp` request.

## Pass-or-fail checks (Review Contract)

Every item below must pass before this step is ready to deploy and tag:

1. **Type-checking passes:** `npm run typecheck` (`wrangler types && tsc`) exits with code `0` and zero errors.
2. **Root cause of the 5-second test timeout is fixed (not hidden):** All tests in `npm test` pass cleanly under Vitest's default 5-second timeout (`vitest.config.ts` has no inflated timeout).
3. **OAuth discovery and unauthorized challenges work:**
   - Unauthenticated or invalid-token requests to `/mcp` return HTTP `401` with RFC 9728 `WWW-Authenticate: Bearer resource_metadata="..."`.
   - `/.well-known/oauth-protected-resource/mcp` advertises `resource` and `authorization_servers`.
   - `/.well-known/oauth-authorization-server/api/auth` (and root fallback) advertises `authorization_endpoint`, `token_endpoint`, `jwks_uri`, `client_id_metadata_document_supported: true`, `code_challenge_methods_supported: ["S256"]`, and `registration_endpoint` (DCR fallback).
4. **End-to-end OAuth 2.1 + PKCE + personal company creation works:**
   - First sign-up/sign-in automatically creates a personal company in D1 with role `admin` and sets `activeOrganizationId`.
   - Authorization code + PKCE `S256` + consent issues a resource-bound JWT containing the chosen company (`org_id`).
5. **Per-user and per-company note isolation holds:**
   - Every note is stored in Workers KV under `org:<orgId>:user:<userId>:note:<noteId>`.
   - A user in another company, and a second user in the same company, cannot list, read (`get_note` or `resources/read`), or delete another user's notes.
6. **Role enforcement and live D1 membership checks hold:**
   - `list_company_members` succeeds for a company `admin` (returning only their own company's members) and returns a clear `403 Forbidden`-style error for a `member`.
   - Demoting an admin to `member` in D1 takes effect on the very next `list_company_members` call with the existing token.
   - Removing a member in D1 causes the very next `/mcp` call with the existing token to be rejected with HTTP `403`.
7. **CIMD fetcher and HTTP security checks hold:**
   - Custom `fetchClientMetadataResource` refuses HTTP `301`, `302`, `303`, `307`, and `308` redirects (tested individually) and rejects non-HTTPS, loopback, private-IP, and credentialed URLs.
   - Custom `fetchClientMetadataResource` lets HTTP `304 Not Modified` through so Better Auth's CIMD plugin can revalidate cached documents with `If-None-Match`.
   - Disallowed browser `Origin` headers on `/mcp` return `403`; HTML auth pages send `X-Frame-Options: DENY`, `Cache-Control: no-store`, and `Content-Security-Policy`; forged `/consent` queries return `400`.
8. **No secrets or ignored artifacts in git:** Only `.dev.vars.example` is tracked; no real secrets, `.dev.vars`, `node_modules/`, or `.wrangler/` files are staged or committed.
9. **Manual deployment & client verification (completed by learner after code approval):**
   - Deployed as `learn-mcp-step-04` with its own KV namespace (`learn-mcp-step-04-notes`), D1 database (`learn-mcp-step-04-auth`), migrations applied, and `BETTER_AUTH_SECRET` set via `wrangler secret put`.
   - Sign-in and per-user notes verified in Claude (`claude.png`) and ChatGPT (`chatgpt.png`), project defence recorded, and tag `step-04-done` pushed.

## Graded quality areas (target: 9.5 / 10; pass-or-fail checks always outrank grades)

- **Correctness:** Full MCP `2026-07-28` + Better Auth 1.7 OAuth 2.1 behavior, clean error handling, and fast deterministic tests.
- **Security and tenant isolation:** Token validation, live membership/role checks, strict KV key scoping, redirect/SSRF protection, CORS/Origin enforcement, and safe secret handling.
- **Clarity:** Readable, well-structured TypeScript in `src/index.ts` and `src/server.ts` with concise comments explaining *why*.

## Client test log

- **Claude:** Created "Step 04 test note", listed notes, and verified `list_company_members` passed as an admin. Screenshot: `images/claude.png`.
- **ChatGPT:** Created "Step 04 ChatGPT test note" and listed 2 notes — both the Claude and ChatGPT notes were visible with no hallucination. Screenshot: `images/chatgpt.png`.

## Reflection

- **What I learned:** I learned how to protect a remote MCP server with OAuth 2.1 and Better Auth backed by Cloudflare D1, issuing company-scoped tokens and enforcing per-company and per-user isolation across KV notes and role-gated tools.
- **What was hard and how I got past it:** The auth-backed Vitest tests were hitting the 5-second timeout. I traced the root causes to unawaited D1 initialization and pure-JS `scrypt` password hashing slowing down the Workers test runtime, and fixed both with lazy auth initialization and PBKDF2 hashing instead of inflating the test timeout.
- **What I will learn next on my own:** Next, I will learn how to build multi-tenant business data (Neon Postgres, relational modeling, and row-level security) on top of this identity layer.

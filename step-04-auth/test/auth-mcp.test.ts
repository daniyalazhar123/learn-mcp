import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
} from "@modelcontextprotocol/server";
import { applyD1Migrations, env, SELF, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createClientMetadataFetcher } from "../src/index";
import { userNoteKey } from "../src/server";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

// Computes an RFC 7636 S256 PKCE code_challenge from a verifier.
async function pkceChallenge(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// Extracts the Cookie header string from one or more Set-Cookie headers.
function extractCookieHeader(response: Response): string {
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = getSetCookie ? getSetCookie.call(response.headers) : [response.headers.get("set-cookie") ?? ""];
  return cookies
    .filter(Boolean)
    .map((header) => header.split(";")[0])
    .join("; ");
}

// Registers a public OAuth client via Dynamic Client Registration (DCR fallback).
async function registerTestClient(clientName: string, redirectUri = "https://client.example/callback") {
  const res = await SELF.fetch("https://example.com/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid profile email offline_access notes:read notes:write",
    }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { client_id: string };
  expect(data.client_id).toBeTruthy();
  return { clientId: data.client_id, redirectUri };
}

// Runs the complete OAuth 2.1 + PKCE flow for a user (sign-up or sign-in),
// optionally choosing a specific company when the user belongs to more than one.
async function obtainAccessToken(options: {
  clientId: string;
  redirectUri: string;
  email: string;
  password: string;
  name?: string;
  mode: "signup" | "signin";
  selectOrganizationId?: string;
}) {
  const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = await pkceChallenge(verifier);
  const state = crypto.randomUUID();

  const authUrl = new URL("https://example.com/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("scope", "openid profile email notes:read notes:write");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "https://example.com/mcp");

  // 1. Unauthenticated /oauth2/authorize redirects to /login with signed oauth_query.
  const authorizeRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(authorizeRes.status).toBe(302);
  const loginLocation = authorizeRes.headers.get("location");
  expect(loginLocation).toContain("/login?");
  const loginQuery = new URL(loginLocation!, "https://example.com").search.slice(1);

  // 2. Sign up or sign in with the signed oauth_query so Better Auth resumes OAuth.
  const authEndpoint =
    options.mode === "signup"
      ? "https://example.com/api/auth/sign-up/email"
      : "https://example.com/api/auth/sign-in/email";
  const authRes = await SELF.fetch(authEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: "https://example.com",
    },
    body: JSON.stringify({
      email: options.email,
      password: options.password,
      ...(options.mode === "signup" ? { name: options.name ?? "Test User" } : {}),
      oauth_query: loginQuery,
    }),
  });
  expect(authRes.status).toBe(200);
  const cookie = extractCookieHeader(authRes);
  expect(cookie).toBeTruthy();
  let stepBody = (await authRes.json()) as { redirect?: boolean; url?: string };
  expect(stepBody.url).toBeTruthy();

  // 3. If redirected to /select-company, pick the requested org and continue.
  let nextUrl = new URL(stepBody.url!, "https://example.com");
  if (nextUrl.pathname === "/select-company") {
    expect(options.selectOrganizationId).toBeTruthy();
    const setOrgRes = await SELF.fetch("https://example.com/api/auth/organization/set-active", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.com", cookie },
      body: JSON.stringify({ organizationId: options.selectOrganizationId }),
    });
    expect(setOrgRes.status).toBe(200);

    const contRes = await SELF.fetch("https://example.com/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.com", cookie },
      body: JSON.stringify({ postLogin: true, oauth_query: nextUrl.search.slice(1) }),
    });
    expect(contRes.status).toBe(200);
    stepBody = (await contRes.json()) as { redirect?: boolean; url?: string };
    expect(stepBody.url).toBeTruthy();
    nextUrl = new URL(stepBody.url!, "https://example.com");
  }

  // 4. If redirected to /consent, approve access.
  if (nextUrl.pathname === "/consent") {
    const consentRes = await SELF.fetch("https://example.com/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.com", cookie },
      body: JSON.stringify({ accept: true, oauth_query: nextUrl.search.slice(1) }),
    });
    expect(consentRes.status).toBe(200);
    stepBody = (await consentRes.json()) as { redirect?: boolean; url?: string };
    expect(stepBody.url).toBeTruthy();
    nextUrl = new URL(stepBody.url!, "https://example.com");
  }

  // 5. Extract authorization code from redirect back to client callback.
  expect(nextUrl.origin + nextUrl.pathname).toBe(options.redirectUri);
  expect(nextUrl.searchParams.get("state")).toBe(state);
  const code = nextUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  // 6. Exchange authorization code + PKCE verifier for a resource-bound JWT access token.
  const tokenRes = await SELF.fetch("https://example.com/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: verifier,
      resource: "https://example.com/mcp",
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string; token_type: string };
  expect(tokens.access_token).toBeTruthy();

  const userRow = await env.AUTH_DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?`)
    .bind(options.email)
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();

  const memberRow = await env.AUTH_DB.prepare(
    `SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
  )
    .bind(userRow!.id)
    .first<{ organizationId: string; role: string }>();
  expect(memberRow?.organizationId).toBeTruthy();

  return {
    accessToken: tokens.access_token,
    userId: userRow!.id,
    orgId: options.selectOrganizationId ?? memberRow!.organizationId,
    role: memberRow!.role,
    cookie,
  };
}

async function callMcp(
  accessToken: string,
  method: string,
  params: Record<string, unknown> | undefined,
  id: string,
) {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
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
  return {
    status: response.status,
    body: JSON.parse(dataLine ? dataLine.slice(5) : text),
  };
}

function callTool(accessToken: string, tool: string, args: Record<string, unknown>, id: string) {
  return callMcp(accessToken, "tools/call", { name: tool, arguments: args }, id);
}

describe("step 04 OAuth discovery, unauthorized challenges, and security headers", () => {
  it("returns 404 on unknown paths", async () => {
    const res = await SELF.fetch("https://example.com/");
    expect(res.status).toBe(404);
  });

  it("rejects unauthenticated /mcp calls with 401 and RFC 9728 WWW-Authenticate header", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "unauth-1", method: "tools/list" }),
    });

    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate");
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      'resource_metadata="https://example.com/.well-known/oauth-protected-resource/mcp"',
    );
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("rejects invalid bearer tokens on /mcp with 401", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer not-a-real-jwt",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "bad-tok-1", method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("serves RFC 9728 protected-resource metadata and RFC 8414 auth server metadata with CIMD + DCR", async () => {
    const prmRes = await SELF.fetch("https://example.com/.well-known/oauth-protected-resource/mcp");
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
      scopes_supported: string[];
    };
    expect(prm.resource).toBe("https://example.com/mcp");
    expect(prm.authorization_servers).toEqual(["https://example.com/api/auth"]);
    expect(prm.bearer_methods_supported).toContain("header");
    expect(prm.scopes_supported).toEqual(expect.arrayContaining(["notes:read", "notes:write"]));

    const asRes = await SELF.fetch("https://example.com/.well-known/oauth-authorization-server/api/auth");
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint?: string;
      jwks_uri: string;
      client_id_metadata_document_supported?: boolean;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.issuer).toBe("https://example.com/api/auth");
    expect(asMeta.authorization_endpoint).toBe("https://example.com/api/auth/oauth2/authorize");
    expect(asMeta.token_endpoint).toBe("https://example.com/api/auth/oauth2/token");
    expect(asMeta.registration_endpoint).toBe("https://example.com/api/auth/oauth2/register");
    expect(asMeta.jwks_uri).toBe("https://example.com/api/auth/jwks");
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.code_challenge_methods_supported).toContain("S256");

    // Root fallback metadata path also resolves cleanly.
    const rootAsRes = await SELF.fetch("https://example.com/.well-known/oauth-authorization-server");
    expect(rootAsRes.status).toBe(200);
    const rootAsMeta = (await rootAsRes.json()) as { issuer: string };
    expect(rootAsMeta.issuer).toBe("https://example.com/api/auth");
  });

  it("enforces Origin checks on /mcp and security headers on auth pages", async () => {
    const evilOriginRes = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "evil-1", method: "tools/list" }),
    });
    expect(evilOriginRes.status).toBe(403);

    const allowedOriginRes = await SELF.fetch("https://example.com/mcp", {
      method: "OPTIONS",
      headers: { origin: "https://claude.ai" },
    });
    expect(allowedOriginRes.status).toBe(204);
    expect(allowedOriginRes.headers.get("access-control-allow-origin")).toBe("https://claude.ai");

    const loginRes = await SELF.fetch("https://example.com/login");
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
    expect(loginRes.headers.get("cache-control")).toBe("no-store");
    expect(loginRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    const forgedConsentRes = await SELF.fetch("https://example.com/consent?client_id=forged");
    expect(forgedConsentRes.status).toBe(400);
  });
});

// Creates a user via email/password sign-up directly (triggering automatic
// personal company creation) without running an extra discarded OAuth flow.
async function signUpUser(options: { email: string; password: string; name: string }) {
  const res = await SELF.fetch("https://example.com/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: "https://example.com",
    },
    body: JSON.stringify(options),
  });
  expect(res.status).toBe(200);
  const userRow = await env.AUTH_DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?`)
    .bind(options.email)
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();
  return { userId: userRow!.id };
}

describe("step 04 OAuth sign-in, per-user note isolation, and admin role checks", () => {
  it("creates a personal admin company on sign-up and scopes notes to org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const client = await registerTestClient("Stockroom Notes Client");

    const alice = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: "alice@stockroom.example",
      password: "Password1234!",
      name: "Alice Admin",
      mode: "signup",
    });
    expect(alice.role).toBe("admin");

    // Authenticated server/discover reports learn-mcp-step-04.
    const discoverRes = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${alice.accessToken}`,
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
    expect(discoverRes.status).toBe(200);
    const discoverText = await discoverRes.text();
    const discoverLine = discoverText.split("\n").find((l) => l.startsWith("data:"));
    const discoverReply = JSON.parse(discoverLine ? discoverLine.slice(5) : discoverText);
    expect(discoverReply.result._meta[SERVER_INFO_META_KEY].name).toBe("learn-mcp-step-04");

    // Create, read via tool & resource, prompt, and delete Alice's own note.
    const created = await callTool(
      alice.accessToken,
      "create_note",
      { title: "Q4 Pricing", body: "Confidential discount sheet for Alice." },
      "alice-create-1",
    );
    expect(created.status).toBe(200);
    const aliceNoteId: string = created.body.result.structuredContent.note.id;

    // Verify exact KV key prefix: org:<orgId>:user:<userId>:note:<noteId>.
    const rawKv = await env.NOTES.get(userNoteKey(alice.orgId, alice.userId, aliceNoteId), "json");
    expect(rawKv).toMatchObject({ id: aliceNoteId, title: "Q4 Pricing" });

    const aliceRead = await callMcp(
      alice.accessToken,
      "resources/read",
      { uri: `note://${aliceNoteId}` },
      "alice-res-read",
    );
    expect(aliceRead.body.result.contents[0].text).toContain("Q4 Pricing");

    const promptRes = await callMcp(
      alice.accessToken,
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "pricing" } },
      "alice-prompt-1",
    );
    expect(promptRes.body.result.messages[0].content.text).toContain("pricing");

    const aliceDelete = await callTool(
      alice.accessToken,
      "delete_note",
      { id: aliceNoteId },
      "alice-del-1",
    );
    expect(aliceDelete.body.result.structuredContent.deleted).toBe(true);
  });

  it("prevents a user in another company from listing, reading, or deleting another user's notes", async () => {
    const client = await registerTestClient("Stockroom Cross-Tenant Client");

    const alice = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: "alice-iso@stockroom.example",
      password: "Password1234!",
      name: "Alice Iso",
      mode: "signup",
    });

    const created = await callTool(
      alice.accessToken,
      "create_note",
      { title: "Alice Secret", body: "Only Alice should see this." },
      "alice-iso-create",
    );
    const aliceNoteId: string = created.body.result.structuredContent.note.id;

    const bob = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: "bob-iso@otherco.example",
      password: "Password1234!",
      name: "Bob Other",
      mode: "signup",
    });
    expect(bob.orgId).not.toBe(alice.orgId);

    const bobList = await callTool(bob.accessToken, "list_notes", {}, "bob-list-1");
    expect(bobList.body.result.structuredContent.notes).toHaveLength(0);

    const bobGet = await callTool(bob.accessToken, "get_note", { id: aliceNoteId }, "bob-get-1");
    expect(bobGet.body.result.isError).toBe(true);
    expect(bobGet.body.result.content[0].text).toMatch(/not found/i);

    const bobResRead = await callMcp(
      bob.accessToken,
      "resources/read",
      { uri: `note://${aliceNoteId}` },
      "bob-res-read-1",
    );
    expect(bobResRead.body.error).toBeDefined();

    const bobDelete = await callTool(
      bob.accessToken,
      "delete_note",
      { id: aliceNoteId },
      "bob-del-1",
    );
    expect(bobDelete.body.result.isError).toBe(true);
  });

  it("isolates notes between teammates in the same company and restricts list_company_members to admins", async () => {
    const client = await registerTestClient("Stockroom Team Client");

    const alice = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: "alice-team@stockroom.example",
      password: "Password1234!",
      name: "Alice Team Admin",
      mode: "signup",
    });

    const created = await callTool(
      alice.accessToken,
      "create_note",
      { title: "Manager 1:1", body: "Private to Alice even inside the same company." },
      "alice-team-create",
    );
    const aliceNoteId: string = created.body.result.structuredContent.note.id;

    // Sign up an outsider (Bob) and a teammate (Carol) in Alice's company.
    await signUpUser({
      email: "bob-outsider@otherco.example",
      password: "Password1234!",
      name: "Bob Outsider",
    });
    const carol = await signUpUser({
      email: "carol-member@stockroom.example",
      password: "Password1234!",
      name: "Carol Member",
    });
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), alice.orgId, carol.userId, "member", new Date().toISOString())
      .run();

    // Carol connects to Alice's company via the company picker (/select-company).
    const carolInAliceOrg = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: "carol-member@stockroom.example",
      password: "Password1234!",
      mode: "signin",
      selectOrganizationId: alice.orgId,
    });

    // Carol cannot read Alice's note even though they share a company.
    const carolGet = await callTool(
      carolInAliceOrg.accessToken,
      "get_note",
      { id: aliceNoteId },
      "carol-get-1",
    );
    expect(carolGet.body.result.isError).toBe(true);

    // Alice (admin) sees Alice and Carol, and never Bob from another company.
    const aliceMembers = await callTool(
      alice.accessToken,
      "list_company_members",
      {},
      "alice-members-1",
    );
    expect(aliceMembers.status).toBe(200);
    expect(aliceMembers.body.result.isError).not.toBe(true);
    const memberEmails: string[] = aliceMembers.body.result.structuredContent.members.map(
      (m: { email: string }) => m.email,
    );
    expect(memberEmails).toEqual(
      expect.arrayContaining(["alice-team@stockroom.example", "carol-member@stockroom.example"]),
    );
    expect(memberEmails).not.toContain("bob-outsider@otherco.example");

    // Carol (member) gets a clear 403-style error.
    const carolMembers = await callTool(
      carolInAliceOrg.accessToken,
      "list_company_members",
      {},
      "carol-members-1",
    );
    expect(carolMembers.status).toBe(200);
    expect(carolMembers.body.result.isError).toBe(true);
    expect(carolMembers.body.result.content[0].text).toMatch(/403 Forbidden/i);
  });

  it("re-checks membership and role in D1 on every request so demotion and removal take effect immediately", async () => {
    const client = await registerTestClient("Stockroom Live Auth Client");

    const alice = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: "alice-live@stockroom.example",
      password: "Password1234!",
      name: "Alice Live",
      mode: "signup",
    });

    // Starts as admin -> list_company_members succeeds.
    const asAdmin = await callTool(alice.accessToken, "list_company_members", {}, "live-admin");
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.result.isError).not.toBe(true);

    // Demote Alice to "member" in D1 without re-issuing her token -> next call gets 403 Forbidden.
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(alice.orgId, alice.userId)
      .run();

    const afterDemotion = await callTool(
      alice.accessToken,
      "list_company_members",
      {},
      "live-demoted",
    );
    expect(afterDemotion.status).toBe(200);
    expect(afterDemotion.body.result.isError).toBe(true);
    expect(afterDemotion.body.result.content[0].text).toMatch(/403 Forbidden/i);

    // Remove Alice from the company in D1 -> next /mcp request gets HTTP 403.
    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(alice.orgId, alice.userId)
      .run();

    const afterRemoval = await callTool(alice.accessToken, "list_notes", {}, "live-removed");
    expect(afterRemoval.status).toBe(403);
    expect(afterRemoval.body.error.message).toMatch(/no longer a member/i);
  });
});

describe("step 04 CIMD client metadata fetcher security", () => {
  it.each([301, 302, 303, 307, 308])(
    "refuses HTTP %i redirect responses",
    async (status) => {
      const mockFetch: typeof fetch = async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status,
          headers: { location: "https://internal.example/metadata.json" },
        });
      };
      const fetcher = createClientMetadataFetcher(mockFetch);

      await expect(
        fetcher("https://chatgpt.com/oauth/client.json", {
          headers: new Headers({ Accept: "application/json" }),
        }),
      ).rejects.toThrow(`refused HTTP ${status} redirect`);
    },
  );

  it("lets 304 Not Modified through so Better Auth can revalidate cached metadata with If-None-Match", async () => {
    let receivedIfNoneMatch: string | null = null;
    const mockFetch: typeof fetch = async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      receivedIfNoneMatch = new Headers(init?.headers).get("if-none-match");
      return new Response(null, {
        status: 304,
        headers: { etag: '"v1"', "cache-control": "public, max-age=3600" },
      });
    };
    const fetcher = createClientMetadataFetcher(mockFetch);

    const response = await fetcher("https://chatgpt.com/oauth/client.json", {
      headers: new Headers({
        Accept: "application/json",
        "If-None-Match": '"v1"',
      }),
    });

    expect(receivedIfNoneMatch).toBe('"v1"');
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v1"');
  });

  it("returns 200 OK metadata documents from public HTTPS URLs and rejects unsafe URLs", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ client_id: "https://chatgpt.com/oauth/client.json" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const fetcher = createClientMetadataFetcher(mockFetch);

    const ok = await fetcher("https://chatgpt.com/oauth/client.json");
    expect(ok.status).toBe(200);

    await expect(fetcher("http://chatgpt.com/oauth/client.json")).rejects.toThrow(/Rejected/);
    await expect(fetcher("https://127.0.0.1/client.json")).rejects.toThrow(/Rejected/);
    await expect(fetcher("https://169.254.169.254/latest/meta-data")).rejects.toThrow(/Rejected/);
    await expect(fetcher("https://user:pass@chatgpt.com/oauth/client.json")).rejects.toThrow(/Rejected/);
  });
});

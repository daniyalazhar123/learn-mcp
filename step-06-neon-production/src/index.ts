import { cimd, validateClientIdUrl } from "@better-auth/cimd";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
  verifyOAuthQueryParams,
  type ClientMetadataResourceFetch,
} from "@better-auth/oauth-provider";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { buildServer, type CallerContext } from "./server";

// Step 06 Worker environment: auth lives in D1 (AUTH_DB) and Neon Postgres is
// reached EXCLUSIVELY through Cloudflare Hyperdrive (HYPERDRIVE) using the
// least-privilege stockroom_app connector role. No DATABASE_URL secret is bound.
export type AppEnv = Omit<Env, "BETTER_AUTH_URL"> & {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  HYPERDRIVE: Hyperdrive;
};

const MCP_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "sales:read",
  "sales:write",
] as const;
const RESOURCE_SCOPES = ["sales:read", "sales:write"] as const;

// HTTP redirect status codes that a CIMD fetcher MUST refuse to prevent SSRF
// and open-redirect pivots. 304 Not Modified is intentionally NOT in this set:
// Better Auth's CIMD plugin revalidates cached documents with If-None-Match.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Allowed browser origins for cross-origin MCP / OAuth discovery requests.
// Server-to-server MCP clients (Claude and ChatGPT backends) send no Origin
// header and are always allowed.
const ALLOWED_BROWSER_ORIGINS = new Set(["https://claude.ai", "https://chatgpt.com"]);

const MCP_CORS_HEADERS =
  "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name";
const MCP_CORS_METHODS = "GET, POST, DELETE, OPTIONS";
const MCP_CORS_EXPOSE = "WWW-Authenticate, mcp-session-id";

function getRequiredOrigin(env: AppEnv): string {
  const raw = env.BETTER_AUTH_URL?.trim();
  if (!raw) {
    throw new Error("BETTER_AUTH_URL is not configured.");
  }
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("BETTER_AUTH_URL must be an http(s) URL.");
  }
  return parsed.origin;
}

function getRequiredSecret(env: AppEnv): string {
  const secret = env.BETTER_AUTH_SECRET?.trim();
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be configured and at least 32 characters long.");
  }
  return secret;
}

function isLoopbackOrigin(originUrl: URL): boolean {
  return (
    (originUrl.protocol === "http:" || originUrl.protocol === "https:") &&
    (originUrl.hostname === "localhost" ||
      originUrl.hostname === "127.0.0.1" ||
      originUrl.hostname === "[::1]")
  );
}

function isAllowedBrowserOrigin(originHeader: string, serverOrigin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  return (
    parsed.origin === serverOrigin ||
    ALLOWED_BROWSER_ORIGINS.has(parsed.origin) ||
    isLoopbackOrigin(parsed)
  );
}

function applyCorsHeaders(
  response: Response,
  originHeader: string | null,
  options: { allowAnyOrigin?: boolean; methods: string; headers: string; exposeHeaders?: string },
): Response {
  const headers = new Headers(response.headers);
  const allowOrigin = options.allowAnyOrigin ? "*" : originHeader;
  if (allowOrigin) {
    headers.set("Access-Control-Allow-Origin", allowOrigin);
    if (!options.allowAnyOrigin) {
      headers.append("Vary", "Origin");
    }
  }
  headers.set("Access-Control-Allow-Methods", options.methods);
  headers.set("Access-Control-Allow-Headers", options.headers);
  if (options.exposeHeaders) {
    headers.set("Access-Control-Expose-Headers", options.exposeHeaders);
  }
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Workers-safe CIMD metadata fetcher.
// Validates the URL against CIMD draft-02 public-HTTPS rules, disables redirect
// following, rejects 301/302/303/307/308 redirects, and lets 304 Not Modified
// through so Better Auth's CIMD plugin can revalidate cached documents.
export function createClientMetadataFetcher(
  fetchImpl: typeof fetch = fetch,
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const urlError = validateClientIdUrl(rawUrl);
    if (urlError) {
      throw new Error(`Rejected client metadata URL: ${urlError}`);
    }

    const response = await fetchImpl(rawUrl, {
      ...init,
      redirect: "manual",
    });

    if (response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Client metadata fetch must not follow redirects");
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Client metadata fetch refused HTTP ${response.status} redirect`);
    }

    return response;
  };
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch =
  createClientMetadataFetcher();

// Creates a personal company (tenant) on a user's first sign-up or sign-in if
// they don't already belong to one, assigning them the "admin" role.
async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name?: string | null; email?: string | null },
): Promise<string> {
  const existing = await db
    .prepare(
      `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
    )
    .bind(user.id)
    .first<{ organizationId: string }>();

  if (existing?.organizationId) {
    return existing.organizationId;
  }

  const label =
    user.name?.trim() ||
    user.email?.split("@")[0]?.trim() ||
    "Personal";
  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const slug = `personal-${orgId.replace(/-/g, "").slice(0, 12)}`;
  const now = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`,
      )
      .bind(orgId, `${label}'s Company`, slug, now),
    db
      .prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(memberId, orgId, user.id, "admin", now),
  ]);

  return orgId;
}

interface MembershipLookupRow {
  orgId: string;
  orgName: string;
  role: string;
  userId: string;
  email: string;
  userName: string;
}

// Live D1 lookup executed on EVERY /mcp request so member removals and role
// demotions take effect on the very next tool call.
async function lookupCallerMembership(
  db: D1Database,
  orgId: string,
  userId: string,
): Promise<CallerContext | null> {
  const row = await db
    .prepare(
      `SELECT m."organizationId" AS orgId,
              o."name" AS orgName,
              m."role" AS role,
              u."id" AS userId,
              u."email" AS email,
              u."name" AS userName
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND m."userId" = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<MembershipLookupRow>();

  return row ?? null;
}

// Native Web Crypto PBKDF2-HMAC-SHA256 password hashing for Cloudflare Workers.
// Better Auth's default fallback on Workers is pure-JS @noble/hashes scrypt,
// which burns ~3.5s of JS CPU per sign-up/sign-in and exceeds the Workers Free
// CPU limit. Cloudflare's Web Crypto PBKDF2 runs in native C++ and caps
// iterations at 100,000.
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_KEY_BYTES = 32;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function derivePbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    PBKDF2_KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES));
  const derived = await derivePbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2:${PBKDF2_ITERATIONS}:${bytesToHex(salt)}:${bytesToHex(derived)}`;
}

async function verifyPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
  const parts = hash.split(":");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number.parseInt(parts[1], 10);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > PBKDF2_ITERATIONS) {
    return false;
  }
  const salt = hexToBytes(parts[2]);
  const expected = hexToBytes(parts[3]);
  if (!salt || !expected) return false;
  const actual = await derivePbkdf2(password, salt, iterations);
  return constantTimeEqual(actual, expected);
}

export interface CreateAuthOptions {
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
}

// Instantiated per request so Better Auth receives the current request's D1
// binding (AUTH_DB) and never retains stale database handles across isolates.
export function createAuth(env: AppEnv, options?: CreateAuthOptions) {
  const origin = getRequiredOrigin(env);
  const secret = getRequiredSecret(env);
  const resource = `${origin}/mcp`;

  return betterAuth({
    database: env.AUTH_DB,
    secret,
    baseURL: origin,
    basePath: "/api/auth",
    // Disable the standalone /api/auth/token endpoint so all JWTs are issued
    // exclusively through the OAuth 2.1 / MCP flow.
    disabledPaths: ["/token"],
    emailAndPassword: {
      enabled: true,
      password: {
        hash: hashPassword,
        verify: verifyPassword,
      },
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensurePersonalOrganization(env.AUTH_DB, user);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const activeOrgId =
              typeof session.activeOrganizationId === "string" && session.activeOrganizationId
                ? session.activeOrganizationId
                : await ensurePersonalOrganization(env.AUTH_DB, { id: session.userId });
            return {
              data: {
                ...session,
                activeOrganizationId: activeOrgId,
              },
            };
          },
        },
      },
    },
    plugins: [
      // Provides the signing keypair stored in D1 (jwks table) and /api/auth/jwks.
      jwt({ disableSettingJwtHeader: true }),
      // Adds companies (organizations), members and roles. Personal company
      // creators start as "admin".
      organization({ creatorRole: "admin" }),
      // Acts as the OAuth 2.1 authorization server AND publishes RFC 9728
      // protected-resource metadata for `${origin}/mcp`.
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource,
        scopes: [...MCP_SCOPES],
        // Keep Dynamic Client Registration as the spec-allowed fallback for
        // clients that don't use CIMD yet; infer "native" for localhost/custom-scheme
        // clients (like MCP Inspector or Claude Code) while keeping strict web rules.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // Bind each OAuth authorization to the company the user chose when connecting.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await env.AUTH_DB.prepare(
              `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC`,
            )
              .bind(user.id)
              .all<{ organizationId: string }>();

            const orgIds = (memberships.results ?? []).map((row) => row.organizationId);
            if (orgIds.length === 0) {
              const personalOrgId = await ensurePersonalOrganization(env.AUTH_DB, user);
              await env.AUTH_DB.prepare(
                `UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?`,
              )
                .bind(personalOrgId, session.id)
                .run();
              session.activeOrganizationId = personalOrgId;
              return false;
            }

            const activeOrgId =
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : undefined;

            if (!activeOrgId || !orgIds.includes(activeOrgId)) {
              if (orgIds.length === 1) {
                await env.AUTH_DB.prepare(
                  `UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?`,
                )
                  .bind(orgIds[0], session.id)
                  .run();
                session.activeOrganizationId = orgIds[0];
                return false;
              }
              return true;
            }

            return !isContinuation && orgIds.length > 1;
          },
          consentReferenceId: async ({ user, session }) => {
            const activeOrgId =
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : undefined;
            if (!activeOrgId) {
              throw new Error("An active company must be selected before granting access.");
            }
            const membership = await lookupCallerMembership(env.AUTH_DB, activeOrgId, user.id);
            if (!membership) {
              throw new Error("You are not a member of the selected company.");
            }
            return membership.orgId;
          },
        },
        // Embed the verified company ID (org_id) into every issued access token.
        // Roles are NOT trusted from the token: /mcp looks up the live role in D1.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user?.id || !referenceId) {
            throw new Error("Access tokens require a verified user and company.");
          }
          const membership = await lookupCallerMembership(env.AUTH_DB, referenceId, user.id);
          if (!membership) {
            throw new Error("User is no longer a member of the authorized company.");
          }
          return {
            org_id: membership.orgId,
          };
        },
      }),
      // Preferred client registration mechanism in MCP 2026-07-28 (used by ChatGPT
      // and supported by Claude).
      cimd({
        fetchClientMetadataResource:
          options?.fetchClientMetadataResource ?? fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

function callerFromAuthInfo(authInfo: AuthInfo | undefined): CallerContext {
  const caller = authInfo?.extra?.caller as CallerContext | undefined;
  if (!caller || !caller.userId || !caller.orgId || !caller.role) {
    throw new Error("Authenticated caller context is missing.");
  }
  return caller;
}

// Created once when the Worker starts. It holds no request data: for every
// authenticated request it receives the verified caller via authInfo and builds
// a fresh McpServer scoped strictly to that caller.
// Origin validation runs upstream in fetch() so allowedOriginHostnames: "*" is safe.
export const mcpHandler = createMcpHandler(
  ({ authInfo }) => buildServer(callerFromAuthInfo(authInfo)),
  {
    route: "/mcp",
    corsOptions: false,
    allowedOriginHostnames: "*",
  },
);

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function htmlPage(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom Sales MCP</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 440px; margin: 48px auto; padding: 0 16px; color: #111827; background: #f9fafb; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); }
    h1 { font-size: 1.25rem; margin: 0 0 8px; }
    p { color: #4b5563; font-size: 0.92rem; line-height: 1.45; }
    label { display: block; font-size: 0.85rem; font-weight: 600; margin: 12px 0 4px; }
    input, select { width: 100%; box-sizing: border-box; padding: 9px 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 0.95rem; }
    button { margin-top: 16px; width: 100%; padding: 10px 14px; border: 0; border-radius: 8px; font-size: 0.95rem; font-weight: 600; cursor: pointer; background: #111827; color: #fff; }
    button.secondary { background: #e5e7eb; color: #111827; margin-top: 8px; }
    .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
    .tabs button { margin-top: 0; }
    .error { color: #b91c1c; font-size: 0.88rem; margin-top: 12px; min-height: 1.2em; }
    .badge { display: inline-block; background: #f3f4f6; padding: 2px 8px; border-radius: 999px; font-size: 0.8rem; margin: 2px 4px 2px 0; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="card">${body}</div>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function renderLoginPage(): Response {
  return htmlPage(
    "Sign in",
    `<h1>Stockroom Sales MCP</h1>
    <p>Sign in or create an account to connect your company's sales database to your AI client. First-time sign-up creates your personal company automatically.</p>
    <div class="tabs">
      <button type="button" id="tab-signin">Sign in</button>
      <button type="button" id="tab-signup" class="secondary">Create account</button>
    </div>
    <form id="auth-form">
      <div id="name-wrap" class="hidden">
        <label for="name">Name</label>
        <input id="name" name="name" type="text" autocomplete="name" />
      </div>
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocomplete="email" />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" />
      <button type="submit" id="submit-btn">Sign in</button>
      <div class="error" id="error"></div>
    </form>
    <script>
      let mode = "signin";
      const tabSignin = document.getElementById("tab-signin");
      const tabSignup = document.getElementById("tab-signup");
      const nameWrap = document.getElementById("name-wrap");
      const nameInput = document.getElementById("name");
      const submitBtn = document.getElementById("submit-btn");
      const errorEl = document.getElementById("error");

      function setMode(next) {
        mode = next;
        const isSignup = mode === "signup";
        nameWrap.classList.toggle("hidden", !isSignup);
        nameInput.required = isSignup;
        tabSignin.classList.toggle("secondary", isSignup);
        tabSignup.classList.toggle("secondary", !isSignup);
        submitBtn.textContent = isSignup ? "Create account" : "Sign in";
        errorEl.textContent = "";
      }
      tabSignin.addEventListener("click", () => setMode("signin"));
      tabSignup.addEventListener("click", () => setMode("signup"));

      document.getElementById("auth-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        errorEl.textContent = "";
        const oauthQuery = window.location.search.slice(1);
        const payload = {
          email: document.getElementById("email").value.trim(),
          password: document.getElementById("password").value,
        };
        if (mode === "signup") payload.name = nameInput.value.trim();
        if (oauthQuery) payload.oauth_query = oauthQuery;

        const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errorEl.textContent = data.message || data.error_description || data.error || "Authentication failed.";
          return;
        }
        if (typeof data.url === "string" && data.url.length > 0) {
          window.location.assign(data.url);
          return;
        }
        errorEl.style.color = "#065f46";
        errorEl.textContent = "Signed in. You can now connect from Claude or ChatGPT.";
      });
    </script>`,
  );
}

async function renderSelectCompanyPage(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url);
  const rawQuery = url.search.slice(1);
  if (!rawQuery || !(await verifyOAuthQueryParams(rawQuery, getRequiredSecret(env)))) {
    return new Response("Invalid or expired authorization request.", { status: 400 });
  }

  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return Response.redirect(`${getRequiredOrigin(env)}/login?${rawQuery}`, 302);
  }

  const rows = await env.AUTH_DB.prepare(
    `SELECT o."id" AS id, o."name" AS name, m."role" AS role
     FROM "member" m
     INNER JOIN "organization" o ON o."id" = m."organizationId"
     WHERE m."userId" = ?
     ORDER BY o."name" ASC`,
  )
    .bind(session.user.id)
    .all<{ id: string; name: string; role: string }>();

  const companies = rows.results ?? [];
  const optionsHtml = companies
    .map(
      (c) =>
        `<option value="${escapeHtml(c.id)}"${c.id === session.session.activeOrganizationId ? " selected" : ""}>${escapeHtml(c.name)} (${escapeHtml(c.role)})</option>`,
    )
    .join("");

  return htmlPage(
    "Choose company",
    `<h1>Choose a company</h1>
    <p>Signed in as <strong>${escapeHtml(session.user.email)}</strong>. Pick the company this AI client connection will be scoped to.</p>
    <form id="org-form">
      <label for="org">Company</label>
      <select id="org" name="org" required>${optionsHtml}</select>
      <button type="submit">Continue</button>
      <div class="error" id="error"></div>
    </form>
    <script>
      document.getElementById("org-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const errorEl = document.getElementById("error");
        errorEl.textContent = "";
        const organizationId = document.getElementById("org").value;

        const setRes = await fetch("/api/auth/organization/set-active", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ organizationId }),
        });
        if (!setRes.ok) {
          errorEl.textContent = "Could not select company.";
          return;
        }
        const contRes = await fetch("/api/auth/oauth2/continue", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ postLogin: true, oauth_query: window.location.search.slice(1) }),
        });
        const data = await contRes.json().catch(() => ({}));
        if (!contRes.ok || typeof data.url !== "string") {
          errorEl.textContent = data.error_description || data.message || "Could not continue authorization.";
          return;
        }
        window.location.assign(data.url);
      });
    </script>`,
  );
}

async function renderConsentPage(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url);
  const rawQuery = url.search.slice(1);
  if (!rawQuery || !(await verifyOAuthQueryParams(rawQuery, getRequiredSecret(env)))) {
    return new Response("Invalid or expired authorization request.", { status: 400 });
  }

  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return Response.redirect(`${getRequiredOrigin(env)}/login?${rawQuery}`, 302);
  }

  const clientId = url.searchParams.get("client_id") ?? "Unknown client";
  const scopeParam = url.searchParams.get("scope") ?? "";
  const scopes = scopeParam.split(/\s+/).filter(Boolean);
  const activeOrgId = session.session.activeOrganizationId;
  const membership = activeOrgId
    ? await lookupCallerMembership(env.AUTH_DB, activeOrgId, session.user.id)
    : null;

  const clientRow = await env.AUTH_DB.prepare(
    `SELECT "name" FROM "oauthClient" WHERE "clientId" = ? LIMIT 1`,
  )
    .bind(clientId)
    .first<{ name: string | null }>();

  const clientLabel = clientRow?.name?.trim() || clientId;
  const scopesHtml =
    scopes.length > 0
      ? scopes.map((s) => `<span class="badge">${escapeHtml(s)}</span>`).join("")
      : `<span class="badge">default</span>`;

  return htmlPage(
    "Authorize access",
    `<h1>Authorize ${escapeHtml(clientLabel)}</h1>
    <p>Signed in as <strong>${escapeHtml(session.user.email)}</strong>${
      membership
        ? ` in <strong>${escapeHtml(membership.orgName)}</strong> (${escapeHtml(membership.role)})`
        : ""
    }.</p>
    <p>Requested permissions:</p>
    <div>${scopesHtml}</div>
    <button type="button" id="allow-btn">Allow access</button>
    <button type="button" id="deny-btn" class="secondary">Deny</button>
    <div class="error" id="error"></div>
    <script>
      async function respond(accept) {
        const errorEl = document.getElementById("error");
        errorEl.textContent = "";
        const res = await fetch("/api/auth/oauth2/consent", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ accept, oauth_query: window.location.search.slice(1) }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || typeof data.url !== "string") {
          errorEl.textContent = data.error_description || data.message || "Could not complete consent.";
          return;
        }
        window.location.assign(data.url);
      }
      document.getElementById("allow-btn").addEventListener("click", () => respond(true));
      document.getElementById("deny-btn").addEventListener("click", () => respond(false));
    </script>`,
  );
}

// Public OAuth/discovery paths that browser-based MCP clients (such as MCP
// Inspector) need CORS access to without credentials.
function isPublicOAuthCorsPath(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    pathname === "/api/auth/.well-known/oauth-authorization-server" ||
    pathname === "/api/auth/.well-known/openid-configuration" ||
    pathname === "/api/auth/jwks" ||
    pathname === "/api/auth/oauth2/token" ||
    pathname === "/api/auth/oauth2/register" ||
    pathname === "/api/auth/oauth2/revoke"
  );
}

export default {
  async fetch(request: Request, env: AppEnv): Promise<Response> {
    const url = new URL(request.url);
    const origin = getRequiredOrigin(env);
    const requestOrigin = request.headers.get("origin");

    // 1. Routes that never touch Better Auth / D1.
    // Constructing betterAuth() kicks off async plugin init (including D1
    // queries), so we must NEVER call createAuth(env) on routes that return
    // early without awaiting it — leaving an unawaited D1 promise breaks
    // Workers request I/O isolation.
    if (isPublicOAuthCorsPath(url.pathname) && request.method === "OPTIONS") {
      return applyCorsHeaders(new Response(null, { status: 204 }), requestOrigin, {
        allowAnyOrigin: true,
        methods: "GET, POST, OPTIONS",
        headers: "Content-Type, Accept, Authorization",
      });
    }

    if (url.pathname === "/login" && request.method === "GET") {
      return renderLoginPage();
    }

    // 2. Public OAuth discovery & Better Auth endpoints
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const auth = createAuth(env);
      const response = await oauthProviderAuthServerMetadata(auth)(request);
      return applyCorsHeaders(response, requestOrigin, {
        allowAnyOrigin: true,
        methods: "GET, HEAD, OPTIONS",
        headers: "Content-Type, Accept",
      });
    }

    if (url.pathname === "/.well-known/openid-configuration") {
      const auth = createAuth(env);
      const response = await oauthProviderOpenIdConfigMetadata(auth)(request);
      return applyCorsHeaders(response, requestOrigin, {
        allowAnyOrigin: true,
        methods: "GET, HEAD, OPTIONS",
        headers: "Content-Type, Accept",
      });
    }

    if (url.pathname.startsWith("/.well-known/") || url.pathname.startsWith("/api/auth/")) {
      const auth = createAuth(env);
      const response = await auth.handler(request);
      if (isPublicOAuthCorsPath(url.pathname)) {
        return applyCorsHeaders(response, requestOrigin, {
          allowAnyOrigin: true,
          methods: "GET, POST, HEAD, OPTIONS",
          headers: "Content-Type, Accept, Authorization",
        });
      }
      return response;
    }

    // 3. Interactive browser pages for company selection and consent
    if (url.pathname === "/select-company" && request.method === "GET") {
      return renderSelectCompanyPage(request, env);
    }
    if (url.pathname === "/consent" && request.method === "GET") {
      return renderConsentPage(request, env);
    }

    // 4. Protected MCP endpoint
    if (url.pathname === "/mcp") {
      if (requestOrigin && !isAllowedBrowserOrigin(requestOrigin, origin)) {
        return new Response("Forbidden origin", { status: 403 });
      }

      if (request.method === "OPTIONS") {
        return applyCorsHeaders(new Response(null, { status: 204 }), requestOrigin, {
          allowAnyOrigin: !requestOrigin,
          methods: MCP_CORS_METHODS,
          headers: MCP_CORS_HEADERS,
          exposeHeaders: MCP_CORS_EXPOSE,
        });
      }

      const auth = createAuth(env);
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          const orgId = typeof claims.org_id === "string" ? claims.org_id : "";

          if (!userId || !orgId) {
            return Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: "Access token is missing required user or company claims.",
                },
                id: null,
              },
              { status: 403 },
            );
          }

          // Re-check current membership and role in D1 on every request so
          // removals and demotions take effect immediately.
          const caller = await lookupCallerMembership(env.AUTH_DB, orgId, userId);
          if (!caller) {
            return Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: "Forbidden: you are no longer a member of this company.",
                },
                id: null,
              },
              { status: 403 },
            );
          }

          const bearer = authedRequest.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
          const scopes =
            typeof claims.scope === "string"
              ? claims.scope.split(/\s+/).filter(Boolean)
              : [];

          const authInfo: AuthInfo = {
            token: bearer,
            clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
            scopes,
            ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
            resource: new URL(`${origin}/mcp`),
            extra: { caller },
          };

          return mcpHandler.fetch(authedRequest, { authInfo });
        },
        {
          resource: `${origin}/mcp`,
          challengeScopes: RESOURCE_SCOPES,
        },
      );

      const response = await protectedMcp(request);
      return applyCorsHeaders(response, requestOrigin, {
        allowAnyOrigin: !requestOrigin,
        methods: MCP_CORS_METHODS,
        headers: MCP_CORS_HEADERS,
        exposeHeaders: MCP_CORS_EXPOSE,
      });
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<AppEnv>;

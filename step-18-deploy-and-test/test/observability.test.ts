import { applyD1Migrations, env, SELF, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildToolCallLog,
  classifyToolResult,
  logToolCall,
  traceWorkflowStep,
  withSpan,
} from "../src/observability";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

const BASE = "https://example.com";
const RESOURCE = `${BASE}/mcp`;
const PASSWORD = "Password1234!";

const EXPECTED_TOOLS = [
  "list_recent_events",
  "seed_demo_data",
  "describe_schema",
  "answer_business_question",
  "compare_designs",
  "list_orders",
  "get_order",
  "get_sales_summary",
  "create_order",
  "add_to_draft",
  "view_draft",
  "clear_draft",
  "submit_draft",
  "bulk_import_orders",
  "get_import_status",
  "start_sales_report",
  "get_report_status",
  "approve_report",
  "generate_sales_report",
  "open_order_form",
  "list_my_companies",
  "list_company_members",
  "get_company_settings",
  "update_company_settings",
  "update_company_playbook",
  "invite_member",
  "remove_member",
  "list_audit_log",
  "add_policy_document",
  "semantic_search",
];

const SECRET_STRING = "super-secret-token-value-should-never-be-logged";
const PII_EMAIL = "sensitive-person@example.com";

describe("observability unit tests", () => {
  it("builds the exact required structured tool-call log fields", () => {
    const startedAt = performance.now() - 5;
    const entry = buildToolCallLog(
      { requestId: "req-1", orgId: "org-a", userId: "user-a" },
      "list_orders",
      startedAt,
      { content: [{ type: "text", text: "ok" }] },
    );

    expect(Object.keys(entry).sort()).toEqual(
      [
        "timestamp",
        "request_id",
        "tool_name",
        "org_id",
        "user_id",
        "duration_ms",
        "success",
        "error_type",
      ].sort(),
    );
    expect(Number.isNaN(Date.parse(entry.timestamp))).toBe(false);
    expect(entry.request_id).toBe("req-1");
    expect(entry.tool_name).toBe("list_orders");
    expect(entry.org_id).toBe("org-a");
    expect(entry.user_id).toBe("user-a");
    expect(entry.duration_ms).toBeGreaterThanOrEqual(0);
    expect(entry.success).toBe(true);
    expect(entry.error_type).toBeNull();
  });

  it("classifies tool error results and thrown errors without logging error bodies", () => {
    expect(
      classifyToolResult({
        isError: true,
        content: [{ type: "text", text: "403 Forbidden: missing scope" }],
      }),
    ).toBe("forbidden");
    expect(
      classifyToolResult({
        isError: true,
        content: [{ type: "text", text: "429 rate limit exceeded" }],
      }),
    ).toBe("rate_limit");
    expect(
      classifyToolResult({
        isError: true,
        content: [{ type: "text", text: "CONFIRMATION REQUIRED: confirm first" }],
      }),
    ).toBe("confirmation_required");
    expect(
      classifyToolResult({
        isError: true,
        content: [{ type: "text", text: "Order not found." }],
      }),
    ).toBe("not_found");
    expect(
      classifyToolResult({
        isError: true,
        content: [{ type: "text", text: "Invalid input for tool get_order: orderId is required" }],
      }),
    ).toBe("validation");
    expect(
      classifyToolResult({
        isError: true,
        content: [{ type: "text", text: "Could not summarize sales: database down" }],
      }),
    ).toBe("tool_error");

    const failed = buildToolCallLog(
      { requestId: "req-2", orgId: "org-a", userId: "user-a" },
      "get_order",
      performance.now(),
      undefined,
      new TypeError(`boom ${SECRET_STRING} ${PII_EMAIL}`),
    );
    expect(failed.success).toBe(false);
    expect(failed.error_type).toBe("TypeError");
  });

  it("emits one JSON line per tool call with no arguments, bodies, tokens or PII", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      logToolCall(
        buildToolCallLog(
          { requestId: "req-3", orgId: "org-a", userId: "user-a" },
          "create_order",
          performance.now(),
          { content: [{ type: "text", text: `created for ${PII_EMAIL}` }] },
        ),
      );
    } finally {
      spy.mockRestore();
    }

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.event).toBe("tool_call");
    expect(parsed.tool_name).toBe("create_order");
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "event",
        "timestamp",
        "request_id",
        "tool_name",
        "org_id",
        "user_id",
        "duration_ms",
        "success",
        "error_type",
      ].sort(),
    );
    expect(lines[0]).not.toContain(SECRET_STRING);
    expect(lines[0]).not.toContain(PII_EMAIL);
    expect(lines[0]).not.toContain('"arguments"');
    expect(lines[0]).not.toContain('"content"');
  });

  it("withSpan returns callback results and propagates errors", async () => {
    await expect(withSpan("unit.span", async () => 42)).resolves.toBe(42);
    await expect(
      withSpan("unit.span.error", async () => {
        throw new Error("expected failure");
      }),
    ).rejects.toThrow("expected failure");
  });

  it("traceWorkflowStep wraps step.do calls and preserves results and other methods", async () => {
    const calls: string[] = [];
    const fakeStep = {
      async do(name: string, _config: unknown, fn: () => Promise<unknown>) {
        calls.push(`do:${name}`);
        return fn();
      },
      async waitForEvent(name: string) {
        calls.push(`wait:${name}`);
        return { name };
      },
    };
    const traced = traceWorkflowStep(fakeStep);
    const result = await traced.do("compute-totals", {}, async () => "done");
    expect(result).toBe("done");
    expect(await traced.waitForEvent("manager-approval")).toEqual({
      name: "manager-approval",
    });
    expect(calls).toEqual(["do:compute-totals", "wait:manager-approval"]);
  });
});

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function cookieFrom(response: Response): string {
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const raw = getSetCookie ? getSetCookie.call(response.headers) : [response.headers.get("set-cookie") ?? ""];
  return raw.filter(Boolean).map((h) => h.split(";")[0]).join("; ");
}

async function registerClient(scopes: string) {
  const redirectUri = "https://client.example/callback";
  const res = await SELF.fetch(`${BASE}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: `obs-test-${crypto.randomUUID()}`,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: scopes,
    }),
  });
  expect([200, 201]).toContain(res.status);
  const body = (await res.json()) as { client_id: string };
  return { clientId: body.client_id, redirectUri };
}

async function obtainAccessToken(options: {
  clientId: string;
  redirectUri: string;
  email: string;
  name: string;
  scopes: string;
}) {
  const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = await pkceChallenge(verifier);
  const state = crypto.randomUUID();
  const authUrl = new URL(`${BASE}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("scope", `openid profile email ${options.scopes}`.trim());
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", RESOURCE);

  const authorizeRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(authorizeRes.status).toBe(302);
  const loginQuery = new URL(authorizeRes.headers.get("location")!, BASE).search.slice(1);

  const authRes = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: BASE },
    body: JSON.stringify({
      email: options.email,
      password: PASSWORD,
      name: options.name,
      oauth_query: loginQuery,
    }),
  });
  expect(authRes.status).toBe(200);
  const cookie = cookieFrom(authRes);
  expect(cookie).toBeTruthy();
  let step = (await authRes.json()) as { url?: string };
  expect(step.url).toBeTruthy();
  let nextUrl = new URL(step.url!, BASE);

  if (nextUrl.pathname === "/consent") {
    const consentRes = await SELF.fetch(`${BASE}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({ accept: true, oauth_query: nextUrl.search.slice(1) }),
    });
    expect(consentRes.status).toBe(200);
    step = (await consentRes.json()) as { url?: string };
    nextUrl = new URL(step.url!, BASE);
  }

  expect(nextUrl.origin + nextUrl.pathname).toBe(options.redirectUri);
  const code = nextUrl.searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tokenRes = await SELF.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string };
  const row = await env.AUTH_DB.prepare(
    `SELECT u."id" AS userId, m."organizationId" AS orgId
     FROM "user" u INNER JOIN "member" m ON m."userId" = u."id"
     WHERE lower(u."email") = ? LIMIT 1`,
  )
    .bind(options.email.toLowerCase())
    .first<{ userId: string; orgId: string }>();
  expect(row).toBeTruthy();
  return { accessToken: tokens.access_token, userId: row!.userId, orgId: row!.orgId };
}

async function mcpRpc(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await SELF.fetch(RESOURCE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
  });
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  let body: Record<string, unknown>;
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
      .pop();
    body = dataLine ? (JSON.parse(dataLine) as Record<string, unknown>) : {};
  } else {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }
  return { status: res.status, body };
}

async function captureToolCallLogs(fn: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter(
      (entry): entry is Record<string, unknown> =>
        entry !== null && entry.event === "tool_call",
    );
}

describe("Step 18 integration through the real /mcp endpoint", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  });

  it("lists all 30 verified tools and logs each tool call with tenant identifiers but no secrets or PII", async () => {
    const client = await registerClient("openid profile email sales:read sales:write");
    const emailA = `logs-a-${crypto.randomUUID()}@example.com`;
    const userA = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: emailA,
      name: "Logs A",
      scopes: "sales:read sales:write",
    });

    const toolLogs = await captureToolCallLogs(async () => {
      const listRes = await mcpRpc(userA.accessToken, "tools/list");
      expect(listRes.status).toBe(200);
      const tools = ((listRes.body.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
        (tool) => tool.name,
      );
      expect(tools.sort()).toEqual([...EXPECTED_TOOLS].sort());
      expect(tools).toHaveLength(30);

      const callRes = await mcpRpc(userA.accessToken, "tools/call", {
        name: "list_my_companies",
        arguments: {},
      });
      expect(callRes.status).toBe(200);
      expect((callRes.body.result as { isError?: boolean })?.isError).toBeFalsy();
    });

    expect(toolLogs).toHaveLength(1);
    const entry = toolLogs[0];
    expect(entry.tool_name).toBe("list_my_companies");
    expect(entry.org_id).toBe(userA.orgId);
    expect(entry.user_id).toBe(userA.userId);
    expect(entry.success).toBe(true);
    expect(entry.error_type).toBeNull();
    expect(typeof entry.request_id).toBe("string");
    expect(typeof entry.duration_ms).toBe("number");
    expect(Number.isNaN(Date.parse(String(entry.timestamp)))).toBe(false);
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(userA.accessToken);
    expect(serialized).not.toContain(emailA);
    expect(serialized).not.toContain(PASSWORD);
    expect(serialized).not.toContain(SECRET_STRING);
    expect(serialized).not.toContain("arguments");
  });

  it("logs failed tool calls without leaking the error body and keeps two companies' identities apart", async () => {
    const client = await registerClient("openid profile email sales:read sales:write");
    const emailA = `iso-a-${crypto.randomUUID()}@example.com`;
    const emailB = `iso-b-${crypto.randomUUID()}@example.com`;
    const userA = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: emailA,
      name: "Iso A",
      scopes: "sales:read sales:write",
    });
    const userB = await obtainAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      email: emailB,
      name: "Iso B",
      scopes: "sales:read sales:write",
    });
    expect(userA.orgId).not.toBe(userB.orgId);

    const readOnlyClient = await registerClient("openid profile email sales:read");
    const readOnly = await obtainAccessToken({
      clientId: readOnlyClient.clientId,
      redirectUri: readOnlyClient.redirectUri,
      email: `ro-${crypto.randomUUID()}@example.com`,
      name: "Read Only",
      scopes: "sales:read",
    });

    const toolLogs = await captureToolCallLogs(async () => {
      const resA = await mcpRpc(userA.accessToken, "tools/call", {
        name: "list_my_companies",
        arguments: {},
      });
      expect((resA.body.result as { isError?: boolean })?.isError).toBeFalsy();
      const resB = await mcpRpc(userB.accessToken, "tools/call", {
        name: "list_my_companies",
        arguments: {},
      });
      expect((resB.body.result as { isError?: boolean })?.isError).toBeFalsy();
      const denied = await mcpRpc(readOnly.accessToken, "tools/call", {
        name: "create_order",
        arguments: {
          customerId: "CUST-001",
          items: [{ productId: "SKU-101", quantity: 1 }],
        },
      });
      expect((denied.body.result as { isError?: boolean })?.isError).toBe(true);
    });

    const forA = toolLogs.filter(
      (entry) => entry.org_id === userA.orgId && entry.user_id === userA.userId,
    );
    const forB = toolLogs.filter(
      (entry) => entry.org_id === userB.orgId && entry.user_id === userB.userId,
    );
    expect(forA).toHaveLength(1);
    expect(forB).toHaveLength(1);
    expect(forA[0].org_id).not.toBe(forB[0].org_id);
    expect(forA[0].user_id).not.toBe(forB[0].user_id);
    expect(forA[0].tool_name).toBe("list_my_companies");
    expect(forB[0].tool_name).toBe("list_my_companies");

    const failure = toolLogs.find(
      (entry) =>
        entry.org_id === readOnly.orgId &&
        entry.user_id === readOnly.userId &&
        entry.tool_name === "create_order",
    );
    expect(failure).toBeTruthy();
    expect(failure!.success).toBe(false);
    expect(failure!.error_type).toBe("forbidden");
    const serialized = JSON.stringify(toolLogs);
    expect(serialized).not.toContain(emailA);
    expect(serialized).not.toContain(emailB);
    expect(serialized).not.toContain(readOnly.accessToken);
    expect(serialized).not.toContain("CUST-001");
    expect(serialized).not.toContain("SKU-101");
  });
});

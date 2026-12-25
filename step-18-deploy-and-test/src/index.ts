import { cimd, validateClientIdUrl } from "@better-auth/cimd";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
  verifyOAuthQueryParams,
  type ClientMetadataResourceFetch,
} from "@better-auth/oauth-provider";
import type { AuthInfo, CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepEvent,
} from "cloudflare:workers";
import {
  createMcpServer,
  canImportOrders,
  computeSalesReportTotals,
  computeSalesTotals,
  forTenant,
  getUserStateStub,
  isCompanyAdmin,
  markImportRowsTerminal,
  orderImportMessageSchema,
  processImportRows,
  readSalesReportPages,
  resolveSalesReportPeriodFromWorkflowParams,
  SALES_REPORT_APPROVAL_EVENT,
  SALES_REPORT_CONFIRM_OVER_MONTHS,
  salesReportApprovalPayloadSchema,
  salesReportWorkflowParamsSchema,
  updateSalesReportState,
  type IsolationTier,
  type SalesReportApprovalPayload,
  type SalesReportPeriod,
  type SalesReportSummary,
  type SalesReportWorkflowParams,
  type TenantContext,
  type TenantDatabaseBinding,
} from "./server";
import { EVENT_DLQ, EVENT_QUEUE, eventQueueMessageSchema } from "./events";
import {
  createSalesTaskService,
  SALES_TASK_CONFIRMATION_KEY,
  SALES_TASK_INPUT_EVENT,
  salesTaskElicitationResponseSchema,
  salesTaskInputEventSchema,
  type SalesTaskService,
} from "./task-store";
import { traceWorkflowStep, withSpan } from "./observability";
export { UserState } from "./user-state";

export type AppEnv = Omit<Env, "BETTER_AUTH_URL"> & {
  BETTER_AUTH_SECRET: string;
  STATE_SECRET?: string;
  BETTER_AUTH_URL: string;
};

const MCP_SCOPES = ["openid", "profile", "email", "offline_access", "sales:read", "sales:write"] as const;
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

// Workers-safe CIMD metadata fetcher (draft-02 public-HTTPS rules, no redirects).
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
// they don't already belong to one, registering it in "tenants" as shared tier.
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
    db
      .prepare(
        `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "created_at") VALUES (?, 'shared', 'HYPERDRIVE_SHARED', ?)`,
      )
      .bind(orgId, now),
  ]);

  return orgId;
}

interface TenantLookupRow {
  orgId: string;
  orgName: string;
  role: string;
  userId: string;
  email: string;
  userName: string;
  tier: string | null;
  databaseBinding: string | null;
}

function normalizeTenantRouting(
  rawTier: string | null,
  rawBinding: string | null,
): { tier: IsolationTier; databaseBinding: TenantDatabaseBinding } {
  const tier: IsolationTier = rawTier === "enterprise" ? "enterprise" : "shared";
  if (tier === "enterprise") {
    const databaseBinding: TenantDatabaseBinding =
      rawBinding === "HYPERDRIVE_ENTERPRISE" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE_ENTERPRISE";
    return { tier, databaseBinding };
  }
  return { tier: "shared", databaseBinding: "HYPERDRIVE_SHARED" };
}

// Live D1 lookup executed on EVERY /mcp request so member removals, role
// demotions, and tenant tier changes take effect on the very next call.
export async function resolveTenantContext(
  db: D1Database,
  orgId: string,
  userId: string,
  requestId: string = crypto.randomUUID(),
): Promise<TenantContext | null> {
  const row = await db
    .prepare(
      `SELECT m."organizationId" AS orgId,
              o."name" AS orgName,
              m."role" AS role,
              u."id" AS userId,
              u."email" AS email,
              u."name" AS userName,
              t."tier" AS tier,
              t."database_binding" AS databaseBinding
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       INNER JOIN "user" u ON u."id" = m."userId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE m."organizationId" = ? AND m."userId" = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<TenantLookupRow>();

  if (!row) return null;
  const routing = normalizeTenantRouting(row.tier, row.databaseBinding);
  return {
    orgId: row.orgId,
    orgName: row.orgName,
    userId: row.userId,
    email: row.email,
    userName: row.userName,
    role: row.role,
    tier: routing.tier,
    databaseBinding: routing.databaseBinding,
    requestId,
  };
}

// Native Web Crypto PBKDF2-HMAC-SHA256 password hashing for Cloudflare Workers
// (avoids pure-JS scrypt exceeding the Workers Free CPU budget).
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
// binding (AUTH_DB) and never retains stale handles across isolates.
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
      jwt({ disableSettingJwtHeader: true }),
      organization({ creatorRole: "admin" }),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource,
        scopes: [...MCP_SCOPES],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // Bind each OAuth authorization to the company the user picks when connecting.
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

            // When a user belongs to multiple companies, show /select-company once
            // before consent and never loop once isContinuation is true.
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
            const tenant = await resolveTenantContext(env.AUTH_DB, activeOrgId, user.id);
            if (!tenant) {
              throw new Error("You are not a member of the selected company.");
            }
            return tenant.orgId;
          },
        },
        // Embed ONLY the verified company ID (org_id) into access tokens.
        // Live membership, role, and isolation tier are re-checked in D1 on every /mcp call.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user?.id || !referenceId) {
            throw new Error("Access tokens require a verified user and company.");
          }
          const tenant = await resolveTenantContext(env.AUTH_DB, referenceId, user.id);
          if (!tenant) {
            throw new Error("User is no longer a member of the authorized company.");
          }
          return {
            org_id: tenant.orgId,
          };
        },
      }),
      cimd({
        fetchClientMetadataResource:
          options?.fetchClientMetadataResource ?? fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

function tenantContextFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const ctx = authInfo?.extra?.tenantContext as TenantContext | undefined;
  if (!ctx || !ctx.userId || !ctx.orgId || !ctx.role || !ctx.tier) {
    throw new Error("Verified TenantContext is missing.");
  }
  return ctx;
}

// ============================================================================
// Step 12: Queue Consumers (bulk order imports + dead-letter queue)
// ============================================================================
// The main queue carries tenant-enveloped batch messages. Before writing any
// order the consumer re-resolves membership and role from D1, so a removal or
// demotion mid-import refuses the remaining rows instead of writing them.

export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-18-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-18-order-imports-dlq";

// A minimal tenant context used ONLY to record a refusal in a company's own
// database after the original user lost membership. It never writes orders.
async function resolveCleanupContext(
  authDb: D1Database,
  orgId: string,
  userId: string,
  requestId: string,
): Promise<TenantContext | null> {
  const row = await authDb
    .prepare(
      `SELECT o."name" AS orgName,
              t."tier" AS tier,
              t."database_binding" AS databaseBinding
       FROM "organization" o
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE o."id" = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{ orgName: string; tier: string | null; databaseBinding: string | null }>();
  if (!row) return null;

  const tier: IsolationTier = row.tier === "enterprise" ? "enterprise" : "shared";
  const databaseBinding: TenantDatabaseBinding =
    tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE_SHARED";
  return {
    orgId,
    orgName: row.orgName,
    userId,
    email: "",
    userName: "",
    role: "none",
    tier,
    databaseBinding,
    requestId,
  };
}

// ============================================================================
// Step 13: Durable Sales Report Workflow
// ============================================================================
// The class is defined and bound inside the same Worker that serves /mcp.
// Every run carries the step 7 tenant envelope, and all job state lives in
// Cloudflare's Workflow engine plus the sales_reports row, never in Worker memory.

type TenantResolver = (
  authDb: D1Database,
  orgId: string,
  userId: string,
  requestId: string,
) => Promise<TenantContext | null>;

// Re-checked in the database immediately before publish. The tool already
// required an admin to send the event, but the role may have changed since.
export async function checkSalesReportAuthority(
  authDb: D1Database,
  params: Pick<SalesReportWorkflowParams, "orgId" | "userId" | "requestId">,
  approverUserId: string,
  resolve: TenantResolver = resolveTenantContext,
): Promise<{ ok: true; approverRole: string } | { ok: false; reason: string }> {
  const starter = await resolve(authDb, params.orgId, params.userId, params.requestId);
  if (!starter) {
    return {
      ok: false,
      reason: "The report's starter is no longer a member of this company.",
    };
  }

  const approver = await resolve(authDb, params.orgId, approverUserId, params.requestId);
  if (!approver) {
    return { ok: false, reason: "The approver is no longer a member of this company." };
  }
  if (!isCompanyAdmin(approver.role)) {
    return {
      ok: false,
      reason: `The approver's current role ("${approver.role}") is no longer admin.`,
    };
  }

  return { ok: true, approverRole: approver.role };
}

type SalesTaskConfirmationEventPayload = {
  taskId: string;
  responses: Record<string, Record<string, string | number | boolean | string[]>>;
};

export class SalesReportWorkflow extends WorkflowEntrypoint<
  AppEnv,
  SalesReportWorkflowParams
> {
  async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    rawStep: WorkflowStep,
  ): Promise<{
    status: "published" | "refused" | "expired" | "completed" | "cancelled" | "failed";
    reportId: string;
    reason?: string;
  }> {
    const step = traceWorkflowStep(rawStep);
    const params = salesReportWorkflowParamsSchema.parse(event.payload);
    const mode = params.mode ?? "approval";
    const period = resolveSalesReportPeriodFromWorkflowParams(params);

    const makeTasks = (serviceCtx: TenantContext): SalesTaskService =>
      createSalesTaskService(serviceCtx, {
        runInTenant: forTenant,
        checkMembership: async (orgId, userId) =>
          (await resolveTenantContext(
            this.env.AUTH_DB,
            orgId,
            userId,
            params.requestId,
          )) !== null,
        terminateWorkflow: async (taskId) => {
          try {
            const instance = await this.env.SALES_REPORT_WORKFLOW.get(taskId);
            await instance.terminate();
          } catch {
            // Already settled.
          }
        },
      });

    const starter = await resolveTenantContext(
      this.env.AUTH_DB,
      params.orgId,
      params.userId,
      params.requestId,
    );

    if (!starter) {
      const reason = "The report's starter is no longer a member of this company.";
      const cleanup = await resolveCleanupContext(
        this.env.AUTH_DB,
        params.orgId,
        params.userId,
        params.requestId,
      );
      if (cleanup) {
        if (mode === "task") {
          await updateSalesReportState(cleanup, params.reportId, {
            status: "failed",
            currentStep: "failed",
            failureReason: reason,
          }).catch(() => {});
          await makeTasks(cleanup)
            .fail(params.reportId, { code: -32603, message: reason }, reason)
            .catch(() => {});
        } else {
          await updateSalesReportState(cleanup, params.reportId, {
            status: "refused",
            currentStep: "refused",
            failureReason: reason,
          }).catch(() => {});
        }
      }
      return {
        status: mode === "task" ? "failed" : "refused",
        reportId: params.reportId,
        reason,
      };
    }

    const tasks = makeTasks(starter);
    const periodLabel = period.explicitRange
      ? `${period.startMonth} to ${period.endMonth}`
      : String(period.startYear);

    try {
      await step.do(
        "mark-running",
        { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" }, timeout: "30 seconds" },
        async () => {
          await updateSalesReportState(starter, params.reportId, {
            status: "running",
            currentStep: "reading_sales",
          });
          if (mode === "task") {
            await tasks.progress(
              params.reportId,
              `Reading sales for ${periodLabel}...`,
            );
          }
          return { running: true };
        },
      );

      if (
        mode === "task" &&
        period.monthCount > SALES_REPORT_CONFIRM_OVER_MONTHS
      ) {
        const confirmationKey = SALES_TASK_CONFIRMATION_KEY;
        const confirmationMessage =
          `This sales report covers ${period.monthCount} months (${period.startMonth} to ${period.endMonth}). ` +
          "Confirm that you want to generate it.";

        const requested = await step.do(
          "ask-large-range-confirmation",
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "30 seconds" },
          async () => {
            await updateSalesReportState(starter, params.reportId, {
              status: "awaiting_confirmation",
              currentStep: "awaiting_confirmation",
            });
            return tasks.requestInput(
              params.reportId,
              confirmationKey,
              {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: confirmationMessage,
                  requestedSchema: {
                    type: "object",
                    properties: {
                      confirm: {
                        type: "boolean",
                        title: "Generate this report",
                        description: `Read sales from ${period.startMonth} through ${period.endMonth} and compute the report.`,
                      },
                    },
                    required: ["confirm"],
                  },
                },
              },
              confirmationMessage,
            );
          },
        );

        if (!requested) {
          return { status: "cancelled", reportId: params.reportId };
        }

        let confirmationEvent: WorkflowStepEvent<SalesTaskConfirmationEventPayload> | null = null;
        try {
          confirmationEvent =
            await step.waitForEvent<SalesTaskConfirmationEventPayload>(
              "large-range-confirmation",
              {
                type: SALES_TASK_INPUT_EVENT,
                timeout: "24 hours",
              },
            );
        } catch {
          confirmationEvent = null;
        }

        if (!confirmationEvent) {
          const reason = "No confirmation was received within 24 hours.";
          await step.do(
            "expire-confirmation",
            { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
            async () => {
              await updateSalesReportState(starter, params.reportId, {
                status: "expired",
                currentStep: "expired",
                failureReason: reason,
              });
              await tasks.fail(
                params.reportId,
                { code: -32000, message: reason },
                reason,
              );
              return { expired: true };
            },
          );
          return { status: "expired", reportId: params.reportId, reason };
        }

        const parsedEvent = salesTaskInputEventSchema.safeParse(
          confirmationEvent.payload,
        );
        const parsedAnswer = parsedEvent.success
          ? salesTaskElicitationResponseSchema.safeParse(
              parsedEvent.data.responses[confirmationKey],
            )
          : null;
        const accepted =
          parsedEvent.success &&
          parsedEvent.data.taskId === params.reportId &&
          parsedAnswer?.success === true &&
          parsedAnswer.data.action === "accept" &&
          parsedAnswer.data.content?.confirm === true;

        if (!accepted) {
          const reason =
            "The user declined or cancelled the large report confirmation.";
          await step.do(
            "cancel-after-decline",
            { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
            async () => {
              await tasks.cancel(params.reportId, reason);
              return { cancelled: true };
            },
          );
          return { status: "cancelled", reportId: params.reportId, reason };
        }

        await step.do(
          "resume-after-confirmation",
          { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
          async () => {
            await tasks.markWorking(
              params.reportId,
              `Confirmation received. Reading sales for ${period.startMonth} to ${period.endMonth}...`,
            );
            await updateSalesReportState(starter, params.reportId, {
              status: "running",
              currentStep: "reading_sales",
            });
            return { resumed: true };
          },
        );
      }

      // Each step is idempotent: reads are repeatable, and every write is an
      // UPDATE of the same (org_id, report_id) row.
      const aggregate = await step.do(
        "read-year-sales",
        { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
        async () => readSalesReportPages(starter, period),
      );

      if (mode === "task") {
        await step.do(
          "note-computing",
          { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
          async () => {
            await tasks.progress(params.reportId, "Computing totals...");
            return { noted: true };
          },
        );
      }

      const summary: SalesReportSummary = await step.do(
        "compute-totals",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "1 minute" },
        async () =>
          mode === "task"
            ? computeSalesReportTotals(aggregate, period)
            : computeSalesTotals(aggregate, params.year),
      );

      if (mode === "task") {
        await step.do(
          "save-report",
          { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
          async () => {
            await updateSalesReportState(starter, params.reportId, {
              status: "completed",
              currentStep: "completed",
              summary,
            });
            const result: CallToolResult = {
              content: [
                {
                  type: "text",
                  text:
                    `Sales report ${params.reportId} for ${starter.orgName} (${periodLabel}) completed: ` +
                    `${summary.orderCount} order(s), ${summary.totalUnits} unit(s), total revenue ` +
                    `${summary.totalRevenue.toFixed(2)} ${summary.currency}.`,
                },
              ],
              structuredContent: {
                organizationName: starter.orgName,
                reportId: params.reportId,
                status: "completed",
                currentStep: "completed",
                year: summary.year,
                periodStart: summary.periodStart ?? period.startMonth,
                periodEnd: summary.periodEnd ?? period.endMonth,
                summary,
              },
            };
            await tasks.complete(params.reportId, result, "Report completed.");
            return { saved: true };
          },
        );
        return { status: "completed", reportId: params.reportId };
      }

      await step.do(
        "save-report",
        { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
        async () => {
          await updateSalesReportState(starter, params.reportId, {
            status: "awaiting_approval",
            currentStep: "awaiting_approval",
            summary,
          });
          return { saved: true };
        },
      );

      await step.do(
        "mark-waiting-for-approval",
        { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
        async () => {
          await updateSalesReportState(starter, params.reportId, {
            status: "awaiting_approval",
            currentStep: "waiting_for_approval",
          });
          return { waiting: true };
        },
      );

      let approval: WorkflowStepEvent<SalesReportApprovalPayload> | null = null;
      try {
        approval = await step.waitForEvent<SalesReportApprovalPayload>("manager-approval", {
          type: SALES_REPORT_APPROVAL_EVENT,
          timeout: "24 hours",
        });
      } catch {
        approval = null;
      }

      if (!approval) {
        await step.do(
          "mark-expired",
          { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
          async () => {
            await updateSalesReportState(starter, params.reportId, {
              status: "expired",
              currentStep: "expired",
              failureReason: "No manager approved the report within 24 hours.",
            });
            return { expired: true };
          },
        );
        return { status: "expired", reportId: params.reportId };
      }

      const approvalPayload = salesReportApprovalPayloadSchema.parse(approval.payload);
      const authority = await step.do(
        "recheck-authority",
        { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
        async () =>
          checkSalesReportAuthority(
            this.env.AUTH_DB,
            params,
            approvalPayload.approverUserId,
          ),
      );

      if (!authority.ok) {
        await step.do(
          "refuse-report",
          { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "30 seconds" },
          async () => {
            await updateSalesReportState(starter, params.reportId, {
              status: "refused",
              currentStep: "refused",
              failureReason: authority.reason,
            });
            return { refused: true };
          },
        );
        return {
          status: "refused",
          reportId: params.reportId,
          reason: authority.reason,
        };
      }

      await step.do(
        "publish-report",
        { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
        async () => {
          await updateSalesReportState(starter, params.reportId, {
            status: "published",
            currentStep: "published",
            approverUserId: approvalPayload.approverUserId,
          });
          return { published: true };
        },
      );

      return { status: "published", reportId: params.reportId };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const cleanup =
        starter ??
        (await resolveCleanupContext(
          this.env.AUTH_DB,
          params.orgId,
          params.userId,
          params.requestId,
        ));
      if (cleanup) {
        try {
          await step.do(
            "mark-failed",
            { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "30 seconds" },
            async () => {
              await updateSalesReportState(cleanup, params.reportId, {
                status: "failed",
                currentStep: "failed",
                failureReason: reason,
              });
              if (mode === "task") {
                await makeTasks(cleanup)
                  .fail(
                    params.reportId,
                    { code: -32603, message: reason },
                    reason,
                  )
                  .catch(() => {});
              }
              return { failed: true };
            },
          );
        } catch {
          // The original failure still propagates; do not mask it with cleanup.
        }
      }
      throw error;
    }
  }
}

export async function processImportQueueMessage(
  authDb: D1Database,
  raw: unknown,
): Promise<void> {
  const message = orderImportMessageSchema.parse(raw);
  const rowNumbers = message.rows.map((row) => row.rowNumber);

  const tenant = await resolveTenantContext(
    authDb,
    message.orgId,
    message.userId,
    message.requestId,
  );

  if (!tenant || !canImportOrders(tenant.role)) {
    const cleanup =
      tenant ??
      (await resolveCleanupContext(authDb, message.orgId, message.userId, message.requestId));
    if (!cleanup) return;
    await markImportRowsTerminal(
      cleanup,
      message.importId,
      rowNumbers,
      "refused",
      tenant
        ? `Your role in this company ("${tenant.role}") may no longer import orders.`
        : "You are no longer a member of this company.",
    );
    return;
  }

  await processImportRows(tenant, message.importId, message.rows);
}

export async function processDlqQueueMessage(authDb: D1Database, raw: unknown): Promise<void> {
  const message = orderImportMessageSchema.parse(raw);
  const tenant = await resolveTenantContext(
    authDb,
    message.orgId,
    message.userId,
    message.requestId,
  );
  const ctx =
    tenant ??
    (await resolveCleanupContext(authDb, message.orgId, message.userId, message.requestId));
  if (!ctx) return;

  await markImportRowsTerminal(
    ctx,
    message.importId,
    message.rows.map((row) => row.rowNumber),
    "failed",
    "The batch gave up after repeated retries (dead-lettered); this row was not imported.",
  );
}

// ============================================================================
// Step 15: Event Queue Consumer (fan-out to subscribed company members)
// ============================================================================
// Events are written to public.event_outbox in the same transaction as the
// business change, then published to the events Queue. The consumer re-checks
// the originating user's current membership from D1 before fan-out, finds
// every current member of that company, and delivers only to those whose
// UserState Durable Object has a subscription for the event. Each object
// deduplicates by eventId and tracks the last threshold sent per month.

export interface EventDeliverySummary {
  deliveredUserIds: string[];
  duplicateUserIds: string[];
  skippedUserIds: string[];
}

export async function processEventQueueMessage(
  authDb: D1Database,
  raw: unknown,
): Promise<EventDeliverySummary> {
  const message = eventQueueMessageSchema.parse(raw);
  const summary: EventDeliverySummary = {
    deliveredUserIds: [],
    duplicateUserIds: [],
    skippedUserIds: [],
  };

  // Authority at run time: the originating user must still be a member.
  const tenant = await resolveTenantContext(
    authDb,
    message.orgId,
    message.userId,
    message.requestId,
  );
  if (!tenant) {
    console.error(
      JSON.stringify({
        event: "event_delivery_refused",
        requestId: message.requestId,
        orgId: message.orgId,
        userId: message.userId,
        eventId: message.eventId,
        eventName: message.eventName,
        reason: "The event's originating user is no longer a member of this company.",
      }),
    );
    return summary;
  }

  const members = await authDb
    .prepare(
      `SELECT "userId" AS userId
         FROM "member"
        WHERE "organizationId" = ?
        ORDER BY "userId" ASC`,
    )
    .bind(message.orgId)
    .all<{ userId: string }>();

  const payload: Record<string, unknown> = { ...message.payload };
  for (const member of members.results ?? []) {
    const stub = getUserStateStub({ orgId: message.orgId, userId: member.userId });
    const result = await stub.deliverEvent({
      eventId: message.eventId,
      eventName: message.eventName,
      payload,
      occurredAt: message.occurredAt,
    });
    if (result.delivered) {
      summary.deliveredUserIds.push(member.userId);
    } else if (result.duplicate) {
      summary.duplicateUserIds.push(member.userId);
    } else {
      summary.skippedUserIds.push(member.userId);
    }
  }

  return summary;
}

export async function processEventDlqQueueMessage(
  authDb: D1Database,
  raw: unknown,
): Promise<void> {
  const message = eventQueueMessageSchema.parse(raw);
  const tenant = await resolveTenantContext(
    authDb,
    message.orgId,
    message.userId,
    message.requestId,
  );
  const ctx =
    tenant ?? (await resolveCleanupContext(authDb, message.orgId, message.userId, message.requestId));
  if (!ctx) return;

  await forTenant(ctx, async (client) => {
    await client.query(
      `UPDATE public.event_outbox
          SET delivery_failed_at = now()
        WHERE org_id = $1 AND event_id = $2`,
      [ctx.orgId, message.eventId],
    );
  });

  console.error(
    JSON.stringify({
      event: "event_dead_lettered",
      requestId: message.requestId,
      orgId: message.orgId,
      eventId: message.eventId,
      eventName: message.eventName,
    }),
  );
}

export async function handleQueueBatch(
  batch: MessageBatch<unknown>,
  workerEnv: Pick<AppEnv, "AUTH_DB">,
): Promise<void> {
  // Staging and production use their own queue names, so match the shared
  // suffixes rather than only the production constants.
  const isDlq =
    batch.queue === ORDER_IMPORTS_DLQ || batch.queue.endsWith("-order-imports-dlq");
  const isEventQueue = batch.queue === EVENT_QUEUE || batch.queue.endsWith("-events");
  const isEventDlq = batch.queue === EVENT_DLQ || batch.queue.endsWith("-events-dlq");
  for (const message of batch.messages) {
    try {
      await withSpan(`queue.${batch.queue}.process`, async () => {
        if (isEventDlq) {
          await processEventDlqQueueMessage(workerEnv.AUTH_DB, message.body);
        } else if (isEventQueue) {
          await processEventQueueMessage(workerEnv.AUTH_DB, message.body);
        } else if (isDlq) {
          await processDlqQueueMessage(workerEnv.AUTH_DB, message.body);
        } else {
          await processImportQueueMessage(workerEnv.AUTH_DB, message.body);
        }
      });
      message.ack();
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "queue_message_error",
          queue: batch.queue,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      message.retry();
    }
  }
}

// Created once at module level. Holds no request state: for every authenticated
// request it receives the verified TenantContext via authInfo and builds a fresh
// McpServer scoped strictly to that company and user.
export const mcpHandler = createMcpHandler(
  ({ authInfo }) => createMcpServer(tenantContextFromAuthInfo(authInfo)),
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

function htmlPage(title: string, body: string, status = 200): Response {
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
    .success { color: #065f46; font-size: 0.9rem; margin-top: 12px; }
    .badge { display: inline-block; background: #f3f4f6; padding: 2px 8px; border-radius: 999px; font-size: 0.8rem; margin: 2px 4px 2px 0; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="card">${body}</div>
</body>
</html>`;

  return new Response(html, {
    status,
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

function renderLoginPage(nextPath?: string): Response {
  const safeNext = nextPath && nextPath.startsWith("/") && !nextPath.startsWith("//") ? nextPath : "";
  return htmlPage(
    "Sign in",
    `<h1>Stockroom Sales MCP</h1>
    <p>Sign in or create an account to connect your company's sales database to your AI client. First-time sign-up creates your personal company automatically.</p>
    <div class="tabs">
      <button type="button" id="tab-signin">Sign in</button>
      <button type="button" id="tab-signup" class="secondary">Create account</button>
    </div>
    <form id="auth-form" data-next="${escapeHtml(safeNext)}">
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
      const form = document.getElementById("auth-form");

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

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        errorEl.textContent = "";
        const params = new URLSearchParams(window.location.search);
        const nextUrl = form.dataset.next || "";
        const hasOAuth = params.has("client_id") || params.has("sig");
        const payload = {
          email: document.getElementById("email").value.trim(),
          password: document.getElementById("password").value,
        };
        if (mode === "signup") payload.name = nameInput.value.trim();
        if (hasOAuth) payload.oauth_query = window.location.search.slice(1);

        const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
        const res = await fetch(endpoint, {
          method: "POST",
          credentials: "same-origin",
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
        if (nextUrl) {
          window.location.assign(nextUrl);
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
    <p>Signed in as <strong>${escapeHtml(session.user.email)}</strong>. Pick the company this AI client connection will be scoped to for the life of this token.</p>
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
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ organizationId }),
        });
        if (!setRes.ok) {
          errorEl.textContent = "Could not select company. You must be a member of the chosen company.";
          return;
        }
        const contRes = await fetch("/api/auth/oauth2/continue", {
          method: "POST",
          credentials: "same-origin",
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
  const tenant = activeOrgId
    ? await resolveTenantContext(env.AUTH_DB, activeOrgId, session.user.id)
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
      tenant
        ? ` in <strong>${escapeHtml(tenant.orgName)}</strong> (${escapeHtml(tenant.role)})`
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
          credentials: "same-origin",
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

interface InvitationLookupRow {
  id: string;
  organizationId: string;
  orgName: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: string;
}

// Signed-in invitation acceptance flow (Step 07):
// Because this server sends no outbound email, an invitation may ONLY be accepted
// by a signed-in user whose emailVerified === true AND whose verified email matches
// the invitation email (case-insensitively).
async function handleInvitationGet(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url);
  const invitationId = url.searchParams.get("id")?.trim() ?? "";
  if (!invitationId) {
    return htmlPage("Invitation", "<h1>Invalid invitation</h1><p>Missing invitation ID.</p>", 400);
  }

  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    const next = `/invitations/accept?id=${encodeURIComponent(invitationId)}`;
    return Response.redirect(`${getRequiredOrigin(env)}/login?next=${encodeURIComponent(next)}`, 302);
  }

  const invitation = await env.AUTH_DB.prepare(
    `SELECT i."id" AS id,
            i."organizationId" AS organizationId,
            o."name" AS orgName,
            i."email" AS email,
            i."role" AS role,
            i."status" AS status,
            i."expiresAt" AS expiresAt
     FROM "invitation" i
     INNER JOIN "organization" o ON o."id" = i."organizationId"
     WHERE i."id" = ?
     LIMIT 1`,
  )
    .bind(invitationId)
    .first<InvitationLookupRow>();

  if (
    !invitation ||
    invitation.status !== "pending" ||
    new Date(invitation.expiresAt).getTime() <= Date.now()
  ) {
    return htmlPage(
      "Invitation unavailable",
      "<h1>Invitation unavailable</h1><p>This invitation was not found, has already been used, or has expired.</p>",
      404,
    );
  }

  if (!session.user.emailVerified) {
    return htmlPage(
      "Email verification required",
      `<h1>Verified email required</h1>
      <p>Signed in as <strong>${escapeHtml(session.user.email)}</strong>, but your email address is not verified. Verify your email before accepting company invitations.</p>`,
      403,
    );
  }

  if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    return htmlPage(
      "Email mismatch",
      `<h1>Invitation cannot be accepted</h1>
      <p>You are signed in as <strong>${escapeHtml(session.user.email)}</strong>, which does not match this invitation.</p>`,
      403,
    );
  }

  const role = invitation.role || "member";
  return htmlPage(
    "Accept invitation",
    `<h1>Join ${escapeHtml(invitation.orgName)}</h1>
    <p>Signed in with verified email <strong>${escapeHtml(session.user.email)}</strong>. Accept this invitation to join <strong>${escapeHtml(invitation.orgName)}</strong> as <strong>${escapeHtml(role)}</strong>.</p>
    <form id="accept-form">
      <button type="submit">Accept invitation</button>
      <div class="error" id="error"></div>
      <div class="success" id="success"></div>
    </form>
    <script>
      document.getElementById("accept-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const errorEl = document.getElementById("error");
        const successEl = document.getElementById("success");
        errorEl.textContent = "";
        successEl.textContent = "";
        const res = await fetch("/invitations/accept", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ invitationId: ${JSON.stringify(invitation.id)} }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errorEl.textContent = data.error || "Could not accept invitation.";
          return;
        }
        successEl.textContent = "Joined " + data.organizationName + " as " + data.role + ". Reconnect Claude or ChatGPT to select this company.";
      });
    </script>`,
  );
}

async function handleInvitationPost(request: Request, env: AppEnv): Promise<Response> {
  const origin = getRequiredOrigin(env);
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin && requestOrigin !== origin) {
    return Response.json({ error: "Forbidden origin." }, { status: 403 });
  }

  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return Response.json({ error: "Authentication required." }, { status: 401 });
  }
  if (!session.user.emailVerified) {
    return Response.json(
      { error: "Verified email address is required to accept an invitation." },
      { status: 403 },
    );
  }

  const body = (await request.json().catch(() => null)) as { invitationId?: unknown } | null;
  const invitationId = typeof body?.invitationId === "string" ? body.invitationId.trim() : "";
  if (!invitationId) {
    return Response.json({ error: "invitationId is required." }, { status: 400 });
  }

  const invitation = await env.AUTH_DB.prepare(
    `SELECT i."id" AS id,
            i."organizationId" AS organizationId,
            o."name" AS orgName,
            i."email" AS email,
            i."role" AS role,
            i."status" AS status,
            i."expiresAt" AS expiresAt
     FROM "invitation" i
     INNER JOIN "organization" o ON o."id" = i."organizationId"
     WHERE i."id" = ?
     LIMIT 1`,
  )
    .bind(invitationId)
    .first<InvitationLookupRow>();

  if (
    !invitation ||
    invitation.status !== "pending" ||
    new Date(invitation.expiresAt).getTime() <= Date.now()
  ) {
    return Response.json({ error: "Invitation not found or expired." }, { status: 404 });
  }

  if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    return Response.json(
      { error: "Signed-in email does not match the invitation email." },
      { status: 403 },
    );
  }

  const assignedRole = invitation.role === "admin" ? "admin" : "member";
  const existingMembership = await env.AUTH_DB.prepare(
    `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1`,
  )
    .bind(invitation.organizationId, session.user.id)
    .first<{ id: string }>();

  const statements: D1PreparedStatement[] = [];
  if (!existingMembership) {
    statements.push(
      env.AUTH_DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        invitation.organizationId,
        session.user.id,
        assignedRole,
        new Date().toISOString(),
      ),
    );
  }
  statements.push(
    env.AUTH_DB.prepare(`UPDATE "invitation" SET "status" = 'accepted' WHERE "id" = ?`).bind(
      invitation.id,
    ),
  );
  await env.AUTH_DB.batch(statements);

  return Response.json({
    accepted: true,
    organizationId: invitation.organizationId,
    organizationName: invitation.orgName,
    role: assignedRole,
  });
}

// Public OAuth/discovery paths that browser-based MCP clients need CORS access to.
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
    // Never instantiate createAuth(env) before returning early so no unawaited
    // D1 promises leak across Workers request isolation boundaries.
    if (isPublicOAuthCorsPath(url.pathname) && request.method === "OPTIONS") {
      return applyCorsHeaders(new Response(null, { status: 204 }), requestOrigin, {
        allowAnyOrigin: true,
        methods: "GET, POST, OPTIONS",
        headers: "Content-Type, Accept, Authorization",
      });
    }

    if (url.pathname === "/login" && request.method === "GET") {
      return renderLoginPage(url.searchParams.get("next") ?? undefined);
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

    // 3. Interactive browser pages for company selection, consent, and invitation acceptance
    if (url.pathname === "/select-company" && request.method === "GET") {
      return renderSelectCompanyPage(request, env);
    }
    if (url.pathname === "/consent" && request.method === "GET") {
      return renderConsentPage(request, env);
    }
    if (url.pathname === "/invitations/accept" && request.method === "GET") {
      return handleInvitationGet(request, env);
    }
    if (url.pathname === "/invitations/accept" && request.method === "POST") {
      return handleInvitationPost(request, env);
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

      const requestId = request.headers.get("cf-ray")?.trim() || crypto.randomUUID();
      const auth = createAuth(env);
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
          const expectedResource = `${origin}/mcp`;
          const aud = claims.aud;
          const audValues = Array.isArray(aud) ? aud : typeof aud === "string" ? [aud] : [];
          const audOk = audValues.includes(expectedResource);
          if (!audOk) {
            return Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: "Forbidden: access token audience is not valid for this MCP server.",
                },
                id: null,
              },
              { status: 401 },
            );
          }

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

          // Resolve TenantContext ONCE per request from the verified token plus
          // live D1 membership, role, and tenant tier/binding lookup.
          const tenantContext = await resolveTenantContext(env.AUTH_DB, orgId, userId, requestId);
          if (!tenantContext) {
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

          // Tenant-scoped structured log (no business rows, tokens, or secrets).
          console.log(
            JSON.stringify({
              event: "mcp_request",
              requestId: tenantContext.requestId,
              orgId: tenantContext.orgId,
              userId: tenantContext.userId,
              tier: tenantContext.tier,
              method: authedRequest.method,
            }),
          );

          const bearer =
            authedRequest.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
          const scopes =
            typeof claims.scope === "string"
              ? claims.scope.split(/\s+/).filter(Boolean)
              : [];

          const tenantContextWithScopes = { ...tenantContext, scopes };
          const authInfo: AuthInfo = {
            token: bearer,
            clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
            scopes,
            ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
            resource: new URL(`${origin}/mcp`),
            extra: { tenantContext: tenantContextWithScopes },
          };

          // Make confirmation secret available to tool handlers (never logged).
          (globalThis as any).__STEP17_CONFIRM_SECRET__ =
            env.STATE_SECRET || env.BETTER_AUTH_SECRET;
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

  async queue(batch: MessageBatch<unknown>, env: AppEnv): Promise<void> {
    await handleQueueBatch(batch, env);
  },
} satisfies ExportedHandler<AppEnv>;

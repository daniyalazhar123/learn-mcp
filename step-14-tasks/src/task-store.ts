import { env } from "cloudflare:workers";
import {
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import type {
  CreateTaskParams,
  DetailedTask,
  InputResponses,
  Task,
  TaskAccess,
  TaskStore,
} from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod";
import type { SqlClient, TenantContext } from "./server";

// ============================================================================
// Step 14: Durable MCP Tasks backed by Neon + the Step 13 Workflow
// ============================================================================
// One sales_report_tasks row = one Workflow instance = one report (task_id and
// report_id are the same ID). Every query runs through the tenant gateway's
// forced-RLS transaction, and the store also checks the principal (company +
// user) so another user in the same company cannot read or cancel the task.

export const SALES_TASK_INPUT_EVENT = "report-task-input";

export const salesTaskInputEventSchema = z
  .object({
    taskId: z.string().trim().min(1).max(120),
    responses: z.record(z.string(), z.record(z.string(), z.unknown())),
  })
  .strict();

export type SalesTaskInputEvent = z.infer<typeof salesTaskInputEventSchema>;

export const SALES_TASK_CONFIRMATION_KEY = "confirm-large-report";

export type SalesTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface SalesTaskInputRequest {
  [key: string]: unknown;
  method: string;
  params?: Record<string, unknown>;
}

interface SalesTaskRow extends Record<string, unknown> {
  org_id: string;
  task_id: string;
  report_id: string;
  user_id: string;
  principal: string;
  status: SalesTaskStatus;
  status_message: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  ttl_ms: string | number | null;
  poll_interval_ms: number | string | null;
  expires_at: string | Date | null;
  pending_requests: unknown;
  pending_responses: unknown;
  used_input_keys: unknown;
  context: unknown;
  client_capabilities: unknown;
  result: unknown;
  error: unknown;
}

interface WorkflowInstanceLike {
  sendEvent(event: { type: string; payload: unknown }): Promise<void>;
  terminate(): Promise<void>;
}

interface WorkflowLike {
  get(id: string): Promise<WorkflowInstanceLike>;
}

type RunInTenant = <T>(
  ctx: TenantContext,
  fn: (client: SqlClient) => Promise<T>,
) => Promise<T>;

export interface SalesTaskServiceDeps {
  runInTenant: RunInTenant;
  checkMembership?: (orgId: string, userId: string) => Promise<boolean>;
  terminateWorkflow?: (taskId: string) => Promise<void>;
  sendWorkflowEvent?: (
    taskId: string,
    event: { type: string; payload: SalesTaskInputEvent },
  ) => Promise<void>;
  now?: () => number;
}

export interface SalesTaskService {
  readonly store: TaskStore;
  progress(taskId: string, message: string): Promise<void>;
  markWorking(taskId: string, message: string): Promise<void>;
  requestInput(
    taskId: string,
    key: string,
    request: SalesTaskInputRequest,
    message: string,
  ): Promise<boolean>;
  complete(taskId: string, result: CallToolResult, message?: string): Promise<void>;
  fail(
    taskId: string,
    error: { code: number; message: string; data?: unknown },
    message?: string,
  ): Promise<void>;
  cancel(taskId: string, reason: string): Promise<void>;
}

const TERMINAL_STATUSES = new Set<SalesTaskStatus>([
  "completed",
  "failed",
  "cancelled",
]);

function taskPrincipal(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `${ctx.orgId}:${ctx.userId}`;
}

function formatIso(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  const parsed = parseJson(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function asStringArray(value: unknown): string[] {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function asTtlMs(value: SalesTaskRow["ttl_ms"]): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function asPollInterval(value: SalesTaskRow["poll_interval_ms"]): number | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function rowExpiresAt(row: SalesTaskRow): number | null {
  if (row.expires_at === null || row.expires_at === undefined) return null;
  const time = new Date(row.expires_at).getTime();
  return Number.isNaN(time) ? null : time;
}

function isExpired(row: SalesTaskRow, nowMs: number): boolean {
  const expiresAt = rowExpiresAt(row);
  return expiresAt !== null && expiresAt <= nowMs;
}

function parsePendingRequests(row: SalesTaskRow): Record<string, SalesTaskInputRequest> {
  const raw = asRecord(row.pending_requests);
  if (!raw) return {};
  const result: Record<string, SalesTaskInputRequest> = {};
  for (const [key, value] of Object.entries(raw)) {
    const request = asRecord(value);
    if (!request || typeof request.method !== "string") continue;
    result[key] = {
      method: request.method,
      ...(asRecord(request.params) ? { params: asRecord(request.params) ?? undefined } : {}),
    };
  }
  return result;
}

function parsePendingResponses(row: SalesTaskRow): Record<string, Record<string, unknown>> {
  const raw = asRecord(row.pending_responses);
  if (!raw) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(raw)) {
    const response = asRecord(value);
    if (response) result[key] = response;
  }
  return result;
}

export const salesTaskElicitationResponseSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z
    .record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
    )
    .optional(),
});

function primitiveTypeMatches(value: unknown, type: unknown): boolean {
  switch (type) {
    case "boolean":
      return typeof value === "boolean";
    case "number":
    case "integer":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    default:
      return true;
  }
}

function validateElicitationResponse(
  request: SalesTaskInputRequest,
  rawResponse: unknown,
): Record<string, unknown> | null {
  const parsed = salesTaskElicitationResponseSchema.safeParse(rawResponse);
  if (!parsed.success) return null;
  const response = parsed.data;
  if (response.action !== "accept") {
    return {
      action: response.action,
      ...(response.content ? { content: response.content } : {}),
    };
  }
  const content = response.content ?? {};
  const requestedSchema = asRecord(request.params?.requestedSchema);
  const properties = asRecord(requestedSchema?.properties) ?? {};
  const required = Array.isArray(requestedSchema?.required)
    ? requestedSchema.required.filter((key): key is string => typeof key === "string")
    : [];

  for (const key of required) {
    if (!Object.hasOwn(content, key)) return null;
  }
  for (const [key, value] of Object.entries(content)) {
    const property = asRecord(properties[key]);
    if (!property) {
      // Our requested schemas are closed forms; reject undeclared fields.
      return null;
    }
    if (!primitiveTypeMatches(value, property.type)) return null;
  }
  return { action: "accept", content };
}

function validateInputResponse(
  request: SalesTaskInputRequest,
  rawResponse: unknown,
): Record<string, unknown> | null {
  if (request.method === "elicitation/create") {
    return validateElicitationResponse(request, rawResponse);
  }
  const record = asRecord(rawResponse);
  return record;
}

function clientSupportsInputRequest(
  clientCapabilities: unknown,
  request: SalesTaskInputRequest,
): boolean {
  // A missing capability record (direct store tests) skips the check, matching
  // the reference store. The extension always records declared capabilities.
  if (clientCapabilities === null || clientCapabilities === undefined) return true;
  const capabilities = asRecord(clientCapabilities) ?? {};
  if (request.method === "elicitation/create") {
    const elicitation = asRecord(capabilities.elicitation);
    if (!elicitation) return false;
    if (request.params?.mode === "url") return asRecord(elicitation.url) !== null;
    if (asRecord(elicitation.form) !== null) return true;
    return !Object.hasOwn(elicitation, "form") && !Object.hasOwn(elicitation, "url");
  }
  if (request.method === "sampling/createMessage") {
    const sampling = asRecord(capabilities.sampling);
    if (!sampling) return false;
    if (request.params?.tools !== undefined || request.params?.toolChoice !== undefined) {
      return asRecord(sampling.tools) !== null;
    }
    return true;
  }
  if (request.method === "roots/list") {
    return asRecord(capabilities.roots) !== null;
  }
  return true;
}

const TASK_COLUMNS = `org_id, task_id, report_id, user_id, principal, status,
  status_message, created_at, updated_at, ttl_ms, poll_interval_ms, expires_at,
  pending_requests, pending_responses, used_input_keys, context,
  client_capabilities, result, error`;

async function readRow(
  client: SqlClient,
  ctx: Pick<TenantContext, "orgId">,
  taskId: string,
): Promise<SalesTaskRow | null> {
  const result = await client.query<SalesTaskRow>(
    `SELECT ${TASK_COLUMNS}
       FROM public.sales_report_tasks
      WHERE org_id = $1 AND task_id = $2
      LIMIT 1`,
    [ctx.orgId, taskId],
  );
  return result.rows[0] ?? null;
}

async function defaultTerminateWorkflow(taskId: string): Promise<void> {
  const binding = (env as unknown as { SALES_REPORT_WORKFLOW?: WorkflowLike })
    .SALES_REPORT_WORKFLOW;
  if (!binding) return;
  try {
    const instance = await binding.get(taskId);
    await instance.terminate();
  } catch {
    // Terminating an already-settled Workflow instance is harmless.
  }
}

async function defaultSendWorkflowEvent(
  taskId: string,
  event: { type: string; payload: SalesTaskInputEvent },
): Promise<void> {
  const binding = (env as unknown as { SALES_REPORT_WORKFLOW?: WorkflowLike })
    .SALES_REPORT_WORKFLOW;
  if (!binding) throw new Error("SALES_REPORT_WORKFLOW binding is not configured.");
  const instance = await binding.get(taskId);
  await instance.sendEvent(event);
}

async function defaultCheckMembership(orgId: string, userId: string): Promise<boolean> {
  const authDb = (env as unknown as { AUTH_DB: D1Database }).AUTH_DB;
  const row = await authDb
    .prepare(
      `SELECT 1 AS ok
         FROM "member"
        WHERE "organizationId" = ? AND "userId" = ?
        LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ ok: number }>();
  return row?.ok === 1;
}

function taskFromRow(row: SalesTaskRow): Task {
  const pollInterval = asPollInterval(row.poll_interval_ms);
  return {
    taskId: row.task_id,
    status: row.status,
    ...(row.status_message === null || row.status_message === undefined
      ? {}
      : { statusMessage: row.status_message }),
    createdAt: formatIso(row.created_at),
    lastUpdatedAt: formatIso(row.updated_at),
    ttlMs: asTtlMs(row.ttl_ms),
    ...(pollInterval === undefined ? {} : { pollIntervalMs: pollInterval }),
  };
}

export function createSalesTaskService(
  ctx: TenantContext,
  deps: SalesTaskServiceDeps,
): SalesTaskService {
  const runInTenant = deps.runInTenant;
  const checkMembership = deps.checkMembership ?? defaultCheckMembership;
  const terminateWorkflow = deps.terminateWorkflow ?? defaultTerminateWorkflow;
  const sendWorkflowEvent = deps.sendWorkflowEvent ?? defaultSendWorkflowEvent;
  const now = deps.now ?? (() => Date.now());

  const expectedPrincipal = taskPrincipal(ctx);

  function belongsToCaller(row: SalesTaskRow, access?: TaskAccess): boolean {
    if (row.org_id !== ctx.orgId) return false;
    if (row.user_id !== ctx.userId) return false;
    if (row.principal !== expectedPrincipal) return false;
    // Fail closed: a task bound to a principal is only readable with that exact
    // principal on the tasks/* request.
    if (access?.principal !== expectedPrincipal) return false;
    return true;
  }

  async function readAccessibleRow(
    taskId: string,
    access?: TaskAccess,
  ): Promise<SalesTaskRow | null> {
    const row = await runInTenant(ctx, (client) => readRow(client, ctx, taskId));
    if (!row || !belongsToCaller(row, access)) return null;
    if (isExpired(row, now())) return null;
    return row;
  }

  async function cancelRowAndReport(taskId: string, reason: string): Promise<boolean> {
    const updated = await runInTenant(ctx, async (client) => {
      const rows = await client.query<{ task_id: string }>(
        `UPDATE public.sales_report_tasks
            SET status = 'cancelled',
                status_message = $3,
                pending_requests = '{}'::jsonb,
                pending_responses = '{}'::jsonb,
                updated_at = $4
          WHERE org_id = $1
            AND task_id = $2
            AND status NOT IN ('completed', 'failed', 'cancelled')
          RETURNING task_id`,
        [ctx.orgId, taskId, reason, new Date(now()).toISOString()],
      );
      if (rows.rows.length === 0) return false;
      await client.query(
        `UPDATE public.sales_reports
            SET status = 'cancelled',
                current_step = 'cancelled',
                failure_reason = $3,
                updated_at = now()
          WHERE org_id = $1 AND report_id = $2`,
        [ctx.orgId, taskId, reason],
      );
      return true;
    });
    return updated;
  }

  const store: TaskStore = {
    async create(params: CreateTaskParams): Promise<Task> {
      if (
        params.ttlMs !== null &&
        (!Number.isSafeInteger(params.ttlMs) || params.ttlMs < 0)
      ) {
        throw new RangeError(`ttlMs must be a non-negative integer or null, got ${params.ttlMs}`);
      }
      if (
        params.pollIntervalMs !== undefined &&
        (!Number.isSafeInteger(params.pollIntervalMs) || params.pollIntervalMs < 0)
      ) {
        throw new RangeError(
          `pollIntervalMs must be a non-negative integer, got ${params.pollIntervalMs}`,
        );
      }
      const reportId =
        params.context && typeof params.context.reportId === "string"
          ? params.context.reportId.trim()
          : "";
      if (!reportId || reportId.length > 120) {
        throw new Error("Task context must include a valid reportId.");
      }
      const principal = params.principal ?? expectedPrincipal;
      if (principal !== expectedPrincipal) {
        throw new Error("Task principal does not match the authenticated caller.");
      }

      const nowMs = now();
      const createdAt = new Date(nowMs).toISOString();
      const expiresAt =
        params.ttlMs === null ? null : new Date(nowMs + params.ttlMs).toISOString();

      const existing = await runInTenant(ctx, async (client) => {
        const inserted = await client.query<{ task_id: string }>(
          `INSERT INTO public.sales_report_tasks
             (org_id, task_id, report_id, user_id, principal, status,
              status_message, created_at, updated_at, ttl_ms, poll_interval_ms,
              expires_at, pending_requests, pending_responses, used_input_keys,
              context, client_capabilities)
           VALUES ($1, $2, $3, $4, $5, 'working', $6, $7, $7, $8, $9, $10,
                   '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, $11, $12)
           ON CONFLICT (org_id, task_id) DO NOTHING
           RETURNING task_id`,
          [
            ctx.orgId,
            reportId,
            reportId,
            ctx.userId,
            principal,
            "Report task created.",
            createdAt,
            params.ttlMs,
            params.pollIntervalMs ?? null,
            expiresAt,
            JSON.stringify(params.context ?? {}),
            params.clientCapabilities === undefined
              ? null
              : JSON.stringify(params.clientCapabilities),
          ],
        );
        if (inserted.rows.length > 0) return null;
        const row = await readRow(client, ctx, reportId);
        if (!row) throw new Error("Could not create or find the task.");
        if (row.user_id !== ctx.userId || row.principal !== principal) {
          throw new Error("A report task with this ID already exists.");
        }
        return row;
      });

      if (existing) return taskFromRow(existing);

      return {
        taskId: reportId,
        status: "working",
        statusMessage: "Report task created.",
        createdAt,
        lastUpdatedAt: createdAt,
        ttlMs: params.ttlMs,
        ...(params.pollIntervalMs === undefined
          ? {}
          : { pollIntervalMs: params.pollIntervalMs }),
      };
    },

    async get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
      const row = await readAccessibleRow(taskId, access);
      if (!row) return undefined;

      const base = {
        taskId: row.task_id,
        createdAt: formatIso(row.created_at),
        lastUpdatedAt: formatIso(row.updated_at),
        ttlMs: asTtlMs(row.ttl_ms),
        ...(asPollInterval(row.poll_interval_ms) === undefined
          ? {}
          : { pollIntervalMs: asPollInterval(row.poll_interval_ms) }),
        ...(row.status_message === null || row.status_message === undefined
          ? {}
          : { statusMessage: row.status_message }),
      };

      switch (row.status) {
        case "working":
          return { ...base, status: "working" };
        case "input_required": {
          const requests = parsePendingRequests(row);
          const responses = parsePendingResponses(row);
          const inputRequests: Record<string, SalesTaskInputRequest> = {};
          for (const [key, request] of Object.entries(requests)) {
            if (!Object.hasOwn(responses, key)) inputRequests[key] = request;
          }
          return { ...base, status: "input_required", inputRequests };
        }
        case "completed":
          return {
            ...base,
            status: "completed",
            result: asRecord(row.result) ?? { content: [] },
          };
        case "failed": {
          const error = asRecord(row.error) ?? {
            code: -32603,
            message: "Task failed",
          };
          return {
            ...base,
            status: "failed",
            error: {
              code: typeof error.code === "number" ? error.code : -32603,
              message:
                typeof error.message === "string" ? error.message : "Task failed",
              ...(error.data === undefined ? {} : { data: error.data }),
            },
          };
        }
        case "cancelled":
          return { ...base, status: "cancelled" };
      }
    },

    async update(
      taskId: string,
      inputResponses: InputResponses,
      access?: TaskAccess,
    ): Promise<boolean> {
      const row = await readAccessibleRow(taskId, access);
      if (!row) return false;
      if (TERMINAL_STATUSES.has(row.status)) return true;

      const pendingRequests = parsePendingRequests(row);
      const pendingKeys = Object.keys(pendingRequests);
      if (pendingKeys.length === 0) return true;
      const existingResponses = parsePendingResponses(row);
      const accepted: Record<string, Record<string, unknown>> = {};

      for (const [key, rawResponse] of Object.entries(inputResponses)) {
        if (!Object.hasOwn(pendingRequests, key)) continue;
        if (Object.hasOwn(existingResponses, key)) continue;
        const request = pendingRequests[key];
        const validated = validateInputResponse(request, rawResponse);
        if (!validated) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `inputResponses["${key}"] is not a valid ${request.method} result`,
          );
        }
        accepted[key] = validated;
      }

      const mergedResponses = { ...existingResponses, ...accepted };
      const allAnswered = pendingKeys.every((key) => Object.hasOwn(mergedResponses, key));

      if (!allAnswered) {
        await runInTenant(ctx, async (client) => {
          await client.query(
            `UPDATE public.sales_report_tasks
                SET pending_responses = $3::jsonb,
                    updated_at = $4
              WHERE org_id = $1 AND task_id = $2`,
            [
              ctx.orgId,
              taskId,
              JSON.stringify(mergedResponses),
              new Date(now()).toISOString(),
            ],
          );
        });
        return true;
      }

      // An answer can arrive long after the task started. Re-check membership
      // live before resuming; a removed user cancels the task with a reason.
      const stillMember = await checkMembership(row.org_id, row.user_id);
      if (!stillMember) {
        const reason = "The task's starter is no longer a member of this company.";
        await cancelRowAndReport(taskId, reason);
        await terminateWorkflow(taskId).catch(() => {});
        return true;
      }

      await runInTenant(ctx, async (client) => {
        await client.query(
          `UPDATE public.sales_report_tasks
              SET status = 'working',
                  status_message = $3,
                  pending_requests = '{}'::jsonb,
                  pending_responses = '{}'::jsonb,
                  updated_at = $4
            WHERE org_id = $1 AND task_id = $2`,
          [
            ctx.orgId,
            taskId,
            "Confirmation received. Resuming the report.",
            new Date(now()).toISOString(),
          ],
        );
      });

      try {
        await sendWorkflowEvent(taskId, {
          type: SALES_TASK_INPUT_EVENT,
          payload: { taskId, responses: mergedResponses },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await fail(
          taskId,
          { code: -32603, message: `Could not resume the report Workflow: ${message}` },
        );
      }
      return true;
    },

    async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
      const row = await readAccessibleRow(taskId, access);
      if (!row) return false;
      if (TERMINAL_STATUSES.has(row.status)) return true;

      const reason = "Cancelled by the user.";
      await cancelRowAndReport(taskId, reason);
      await terminateWorkflow(taskId).catch(() => {});
      return true;
    },
  };

  async function progress(taskId: string, message: string): Promise<void> {
    await runInTenant(ctx, async (client) => {
      await client.query(
        `UPDATE public.sales_report_tasks
            SET status = CASE
                  WHEN status = 'input_required' THEN 'input_required'
                  ELSE 'working'
                END,
                status_message = $3,
                updated_at = $4
          WHERE org_id = $1
            AND task_id = $2
            AND status NOT IN ('completed', 'failed', 'cancelled')`,
        [ctx.orgId, taskId, message, new Date(now()).toISOString()],
      );
    });
  }

  async function markWorking(taskId: string, message: string): Promise<void> {
    await runInTenant(ctx, async (client) => {
      await client.query(
        `UPDATE public.sales_report_tasks
            SET status = 'working',
                status_message = $3,
                pending_requests = '{}'::jsonb,
                pending_responses = '{}'::jsonb,
                updated_at = $4
          WHERE org_id = $1
            AND task_id = $2
            AND status NOT IN ('completed', 'failed', 'cancelled')`,
        [ctx.orgId, taskId, message, new Date(now()).toISOString()],
      );
    });
  }

  async function requestInput(
    taskId: string,
    key: string,
    request: SalesTaskInputRequest,
    message: string,
  ): Promise<boolean> {
    return runInTenant(ctx, async (client) => {
      const row = await readRow(client, ctx, taskId);
      if (!row || row.user_id !== ctx.userId || row.principal !== expectedPrincipal) {
        return false;
      }
      if (isExpired(row, now())) return false;
      if (TERMINAL_STATUSES.has(row.status)) return false;
      if (!clientSupportsInputRequest(row.client_capabilities, request)) {
        throw new Error(
          `Task "${taskId}" cannot request input "${key}" (${request.method}): the client did not declare the capability for it.`,
        );
      }
      const usedKeys = asStringArray(row.used_input_keys);
      if (usedKeys.includes(key)) {
        throw new Error(
          `Task "${taskId}" already used the input request key "${key}"; keys are unique per task.`,
        );
      }
      const requests = { [key]: request };
      const updatedRows = await client.query<{ task_id: string }>(
        `UPDATE public.sales_report_tasks
            SET status = 'input_required',
                status_message = $3,
                pending_requests = $4::jsonb,
                pending_responses = '{}'::jsonb,
                used_input_keys = $5::jsonb,
                updated_at = $6
          WHERE org_id = $1
            AND task_id = $2
            AND status NOT IN ('completed', 'failed', 'cancelled')
          RETURNING task_id`,
        [
          ctx.orgId,
          taskId,
          message,
          JSON.stringify(requests),
          JSON.stringify([...usedKeys, key]),
          new Date(now()).toISOString(),
        ],
      );
      return updatedRows.rows.length > 0;
    });
  }

  async function complete(
    taskId: string,
    result: CallToolResult,
    message = "Report completed.",
  ): Promise<void> {
    await runInTenant(ctx, async (client) => {
      await client.query(
        `UPDATE public.sales_report_tasks
            SET status = 'completed',
                status_message = $3,
                pending_requests = '{}'::jsonb,
                pending_responses = '{}'::jsonb,
                result = $4::jsonb,
                error = NULL,
                updated_at = $5
          WHERE org_id = $1
            AND task_id = $2
            AND status NOT IN ('completed', 'failed', 'cancelled')`,
        [
          ctx.orgId,
          taskId,
          message,
          JSON.stringify(result),
          new Date(now()).toISOString(),
        ],
      );
    });
  }

  async function fail(
    taskId: string,
    error: { code: number; message: string; data?: unknown },
    message?: string,
  ): Promise<void> {
    await runInTenant(ctx, async (client) => {
      await client.query(
        `UPDATE public.sales_report_tasks
            SET status = 'failed',
                status_message = $3,
                pending_requests = '{}'::jsonb,
                pending_responses = '{}'::jsonb,
                error = $4::jsonb,
                updated_at = $5
          WHERE org_id = $1
            AND task_id = $2
            AND status NOT IN ('completed', 'failed', 'cancelled')`,
        [
          ctx.orgId,
          taskId,
          message ?? error.message,
          JSON.stringify(error),
          new Date(now()).toISOString(),
        ],
      );
    });
  }

  async function cancel(taskId: string, reason: string): Promise<void> {
    await cancelRowAndReport(taskId, reason);
  }

  return {
    store,
    progress,
    markWorking,
    requestInput,
    complete,
    fail,
    cancel,
  };
}

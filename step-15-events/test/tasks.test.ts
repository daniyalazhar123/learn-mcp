import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createSalesReportRun,
  forTenant,
  setSqlDriverForTesting,
  type ManagedSqlClient,
  type SqlQueryResult,
  type TenantContext,
  type TenantDatabaseBinding,
} from "../src/server";
import {
  createSalesTaskService,
  SALES_TASK_CONFIRMATION_KEY,
  SALES_TASK_INPUT_EVENT,
  salesTaskInputEventSchema,
  type SalesTaskInputRequest,
  type SalesTaskService,
} from "../src/task-store";

interface TaskRecord {
  org_id: string;
  task_id: string;
  report_id: string;
  user_id: string;
  principal: string;
  status: string;
  status_message: string | null;
  created_at: string;
  updated_at: string;
  ttl_ms: number | null;
  poll_interval_ms: number | null;
  expires_at: string | null;
  pending_requests: Record<string, unknown>;
  pending_responses: Record<string, Record<string, unknown>>;
  used_input_keys: string[];
  context: Record<string, unknown>;
  client_capabilities: unknown;
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
}

interface ReportRecord {
  org_id: string;
  report_id: string;
  user_id: string;
  year: number;
  status: string;
  current_step: string;
  summary: unknown;
  approver_user_id: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
}

const taskRows: TaskRecord[] = [];
const reportRows: ReportRecord[] = [];
const TERMINAL = ["completed", "failed", "cancelled"];

function resetDb() {
  taskRows.length = 0;
  reportRows.length = 0;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return (value as T) ?? fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function createFakeDriver() {
  return async (
    _connectionString: string,
    _bindingName: TenantDatabaseBinding,
  ): Promise<ManagedSqlClient> => {
    let inTx = false;
    let tenantId: string | null = null;

    return {
      async query<R extends Record<string, unknown> = Record<string, unknown>>(
        rawText: string,
        values: unknown[] = [],
      ): Promise<SqlQueryResult<R>> {
        const sql = rawText.replace(/\s+/g, " ").trim();

        if (/^BEGIN$/i.test(sql)) {
          inTx = true;
          tenantId = null;
          return { rows: [], rowCount: 0 };
        }
        if (/^(COMMIT|ROLLBACK)$/i.test(sql)) {
          inTx = false;
          tenantId = null;
          return { rows: [], rowCount: 0 };
        }
        if (/^SELECT set_config\('app\.tenant_id'/i.test(sql)) {
          if (!inTx) throw new Error("set_config requires a transaction");
          tenantId = String(values[0] ?? "");
          return { rows: [{ set_config: tenantId } as unknown as R], rowCount: 1 };
        }
        if (!tenantId) throw new Error("RLS fail-closed: app.tenant_id is not set");

        if (/^INSERT INTO public\.sales_reports/i.test(sql)) {
          const orgId = String(values[0]);
          if (orgId !== tenantId) throw new Error("RLS WITH CHECK violation on sales_reports");
          const reportId = String(values[1]);
          if (!reportRows.some((row) => row.org_id === orgId && row.report_id === reportId)) {
            const now = new Date().toISOString();
            reportRows.push({
              org_id: orgId,
              report_id: reportId,
              user_id: String(values[2]),
              year: Number(values[3]),
              status: "queued",
              current_step: "queued",
              summary: null,
              approver_user_id: null,
              failure_reason: null,
              created_at: now,
              updated_at: now,
            });
          }
          return { rows: [], rowCount: 1 };
        }

        if (/UPDATE public\.sales_reports SET status = 'cancelled'/i.test(sql)) {
          const orgId = String(values[0]);
          const reportId = String(values[1]);
          const row = reportRows.find(
            (item) =>
              item.org_id === tenantId &&
              item.org_id === orgId &&
              item.report_id === reportId,
          );
          if (row) {
            row.status = "cancelled";
            row.current_step = "cancelled";
            row.failure_reason = String(values[2]);
            row.updated_at = new Date().toISOString();
          }
          return { rows: [], rowCount: row ? 1 : 0 };
        }

        if (/^INSERT INTO public\.sales_report_tasks/i.test(sql)) {
          const orgId = String(values[0]);
          if (orgId !== tenantId) throw new Error("RLS WITH CHECK violation on sales_report_tasks");
          const taskId = String(values[1]);
          if (taskRows.some((row) => row.org_id === orgId && row.task_id === taskId)) {
            return { rows: [], rowCount: 0 };
          }
          taskRows.push({
            org_id: orgId,
            task_id: String(values[1]),
            report_id: String(values[2]),
            user_id: String(values[3]),
            principal: String(values[4]),
            status: "working",
            status_message: String(values[5]),
            created_at: String(values[6]),
            updated_at: String(values[6]),
            ttl_ms: values[7] === null || values[7] === undefined ? null : Number(values[7]),
            poll_interval_ms:
              values[8] === null || values[8] === undefined ? null : Number(values[8]),
            expires_at: values[9] === null || values[9] === undefined ? null : String(values[9]),
            pending_requests: {},
            pending_responses: {},
            used_input_keys: [],
            context: parseJson<Record<string, unknown>>(values[10], {}),
            client_capabilities: parseJson<unknown>(values[11], null),
            result: null,
            error: null,
          });
          return { rows: [{ task_id: taskId } as unknown as R], rowCount: 1 };
        }

        if (/^SELECT .*FROM public\.sales_report_tasks/i.test(sql)) {
          const orgId = String(values[0]);
          const taskId = String(values[1]);
          const rows = taskRows.filter(
            (row) =>
              row.org_id === tenantId &&
              row.org_id === orgId &&
              row.task_id === taskId,
          );
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        if (/^UPDATE public\.sales_report_tasks/i.test(sql)) {
          const orgId = String(values[0]);
          const taskId = String(values[1]);
          const row = taskRows.find(
            (item) =>
              item.org_id === tenantId &&
              item.org_id === orgId &&
              item.task_id === taskId,
          );
          if (!row) return { rows: [], rowCount: 0 };

          if (/SET pending_responses = \$3/i.test(sql)) {
            row.pending_responses = parseJson<Record<string, Record<string, unknown>>>(values[2], {});
            row.updated_at = String(values[3]);
            return { rows: [], rowCount: 1 };
          }
          if (/SET status = CASE/i.test(sql)) {
            if (!TERMINAL.includes(row.status) && row.status !== "input_required") {
              row.status = "working";
            }
            row.status_message = String(values[2]);
            row.updated_at = String(values[3]);
            return { rows: [], rowCount: 1 };
          }
          if (/SET status = 'cancelled'/i.test(sql)) {
            if (TERMINAL.includes(row.status)) return { rows: [], rowCount: 0 };
            row.status = "cancelled";
            row.status_message = String(values[2]);
            row.pending_requests = {};
            row.pending_responses = {};
            row.updated_at = String(values[3]);
            return { rows: [{ task_id: row.task_id } as unknown as R], rowCount: 1 };
          }
          if (/SET status = 'input_required'/i.test(sql)) {
            if (TERMINAL.includes(row.status)) return { rows: [], rowCount: 0 };
            row.status = "input_required";
            row.status_message = String(values[2]);
            row.pending_requests = parseJson<Record<string, unknown>>(values[3], {});
            row.pending_responses = {};
            row.used_input_keys = parseJson<string[]>(values[4], []);
            row.updated_at = String(values[5]);
            return { rows: [{ task_id: row.task_id } as unknown as R], rowCount: 1 };
          }
          if (/SET status = 'working'/i.test(sql)) {
            if (TERMINAL.includes(row.status)) return { rows: [], rowCount: 0 };
            row.status = "working";
            row.status_message = String(values[2]);
            row.pending_requests = {};
            row.pending_responses = {};
            row.updated_at = String(values[3]);
            return { rows: [], rowCount: 1 };
          }
          if (/SET status = 'completed'/i.test(sql)) {
            if (TERMINAL.includes(row.status)) return { rows: [], rowCount: 0 };
            row.status = "completed";
            row.status_message = String(values[2]);
            row.pending_requests = {};
            row.pending_responses = {};
            row.result = parseJson<Record<string, unknown>>(values[3], {});
            row.error = null;
            row.updated_at = String(values[4]);
            return { rows: [], rowCount: 1 };
          }
          if (/SET status = 'failed'/i.test(sql)) {
            if (TERMINAL.includes(row.status)) return { rows: [], rowCount: 0 };
            row.status = "failed";
            row.status_message = String(values[2]);
            row.pending_requests = {};
            row.pending_responses = {};
            row.error = parseJson<Record<string, unknown>>(values[3], {});
            row.updated_at = String(values[4]);
            return { rows: [], rowCount: 1 };
          }
        }

        throw new Error(`Fake driver does not understand SQL: ${sql.slice(0, 160)}`);
      },
      async end() {},
    };
  };
}

function ctx(orgId: string, userId: string): TenantContext {
  return {
    orgId,
    orgName: `Org ${orgId}`,
    userId,
    email: `${userId}@example.com`,
    userName: userId,
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE_SHARED",
    requestId: `req-${orgId}-${userId}`,
  };
}

function principalFor(tenant: TenantContext): string {
  return `${tenant.orgId}:${tenant.userId}`;
}

interface ServiceHarness {
  service: SalesTaskService;
  events: Array<{
    taskId: string;
    event: { type: string; payload: unknown };
  }>;
  terminated: string[];
  setNow: (value: number) => void;
}

function createService(
  tenant: TenantContext,
  options: {
    checkMembership?: (orgId: string, userId: string) => Promise<boolean>;
    now?: () => number;
  } = {},
): ServiceHarness {
  const events: ServiceHarness["events"] = [];
  const terminated: string[] = [];
  let nowFn = options.now ?? (() => Date.now());
  const service = createSalesTaskService(tenant, {
    runInTenant: forTenant,
    checkMembership: options.checkMembership ?? (async () => true),
    terminateWorkflow: async (taskId) => {
      terminated.push(taskId);
    },
    sendWorkflowEvent: async (taskId, event) => {
      events.push({ taskId, event });
    },
    now: () => nowFn(),
  });
  return {
    service,
    events,
    terminated,
    setNow: (value: number) => {
      nowFn = () => value;
    },
  };
}

const CONFIRMATION_REQUEST: SalesTaskInputRequest = {
  method: "elicitation/create",
  params: {
    mode: "form",
    message: "Generate this report?",
    requestedSchema: {
      type: "object",
      properties: {
        confirm: { type: "boolean", title: "Generate this report" },
      },
      required: ["confirm"],
    },
  },
};

async function createTask(
  service: SalesTaskService,
  tenant: TenantContext,
  reportId: string,
  options: {
    ttlMs?: number | null;
    capabilities?: Record<string, unknown>;
  } = {},
) {
  return service.store.create({
    ttlMs: options.ttlMs === undefined ? 3_600_000 : options.ttlMs,
    pollIntervalMs: 2_000,
    principal: principalFor(tenant),
    context: { reportId },
    clientCapabilities: (options.capabilities ?? {
      elicitation: { form: {} },
    }) as never,
  });
}

beforeAll(() => {
  setSqlDriverForTesting(createFakeDriver());
});

afterAll(() => {
  setSqlDriverForTesting(null);
});

beforeEach(() => {
  resetDb();
});

describe("Step 14: durable sales report task store", () => {
  it("creates a task, returns it by principal, and requests form input with capability checks", async () => {
    const tenant = ctx("org_a", "user-a");
    const { service } = createService(tenant);
    const reportId = "RPT-2025-TASK01";
    await createSalesReportRun(tenant, reportId, 2025);

    const created = await createTask(service, tenant, reportId);
    expect(created).toMatchObject({
      taskId: reportId,
      status: "working",
      ttlMs: 3_600_000,
      pollIntervalMs: 2_000,
    });

    const access = { principal: principalFor(tenant) };
    const working = await service.store.get(reportId, access);
    expect(working?.status).toBe("working");

    const requested = await service.requestInput(
      reportId,
      SALES_TASK_CONFIRMATION_KEY,
      CONFIRMATION_REQUEST,
      "Waiting for confirmation.",
    );
    expect(requested).toBe(true);

    const pending = await service.store.get(reportId, access);
    expect(pending?.status).toBe("input_required");
    if (pending?.status === "input_required") {
      expect(pending.inputRequests[SALES_TASK_CONFIRMATION_KEY]).toEqual(
        CONFIRMATION_REQUEST,
      );
      expect(pending.inputRequests[SALES_TASK_CONFIRMATION_KEY]?.params?.mode).toBe(
        "form",
      );
    }

    await expect(
      service.store.update(reportId, { [SALES_TASK_CONFIRMATION_KEY]: { action: "accept", content: { confirm: "yes" } } }, access),
    ).rejects.toThrow(/not a valid elicitation\/create result/);
    expect(await service.store.get(reportId, access)).toMatchObject({
      status: "input_required",
    });
  });

  it("treats a duplicate start for the same report as idempotent and refuses another user", async () => {
    const tenant = ctx("org_a", "user-a");
    const { service } = createService(tenant);
    const reportId = "RPT-2025-DUPLICATE";
    await createSalesReportRun(tenant, reportId, 2025);

    const first = await createTask(service, tenant, reportId);
    const second = await createTask(service, tenant, reportId);
    expect(first.taskId).toBe(reportId);
    expect(second).toMatchObject({
      taskId: reportId,
      status: "working",
      ttlMs: 3_600_000,
      pollIntervalMs: 2_000,
    });
    expect(taskRows).toHaveLength(1);

    const bob = ctx("org_a", "user-b");
    const { service: bobService } = createService(bob);
    await expect(createTask(bobService, bob, reportId)).rejects.toThrow(/already exists/i);
    expect(taskRows).toHaveLength(1);
  });

  it("rejects input requests the creating client did not declare", async () => {
    const tenant = ctx("org_a", "user-a");
    const { service } = createService(tenant);
    const reportId = "RPT-2025-NOCAP";
    await createSalesReportRun(tenant, reportId, 2025);
    await createTask(service, tenant, reportId, { capabilities: {} });

    await expect(
      service.requestInput(
        reportId,
        SALES_TASK_CONFIRMATION_KEY,
        CONFIRMATION_REQUEST,
        "Waiting.",
      ),
    ).rejects.toThrow(/did not declare the capability/);
  });

  it("accumulates partial answers, resumes the Workflow once, and rejects reused input keys", async () => {
    const tenant = ctx("org_a", "user-a");
    const { service, events } = createService(tenant);
    const reportId = "RPT-2025-PARTIAL";
    await createSalesReportRun(tenant, reportId, 2025);
    await createTask(service, tenant, reportId);
    const access = { principal: principalFor(tenant) };

    await service.requestInput(
      reportId,
      SALES_TASK_CONFIRMATION_KEY,
      CONFIRMATION_REQUEST,
      "Waiting.",
    );

    // Unknown keys are ignored and do not complete the task.
    expect(
      await service.store.update(reportId, { unknown: { action: "accept" } }, access),
    ).toBe(true);
    expect(events).toHaveLength(0);
    expect((await service.store.get(reportId, access))?.status).toBe("input_required");

    const accepted = {
      action: "accept" as const,
      content: { confirm: true },
    };
    expect(
      await service.store.update(
        reportId,
        { [SALES_TASK_CONFIRMATION_KEY]: accepted },
        access,
      ),
    ).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.taskId).toBe(reportId);
    expect(events[0]?.event.type).toBe(SALES_TASK_INPUT_EVENT);
    const parsedEvent = salesTaskInputEventSchema.parse(events[0]?.event.payload);
    expect(parsedEvent).toEqual({
      taskId: reportId,
      responses: { [SALES_TASK_CONFIRMATION_KEY]: accepted },
    });
    expect(await service.store.get(reportId, access)).toMatchObject({
      status: "working",
      statusMessage: "Confirmation received. Resuming the report.",
    });

    await expect(
      service.requestInput(
        reportId,
        SALES_TASK_CONFIRMATION_KEY,
        CONFIRMATION_REQUEST,
        "Waiting again.",
      ),
    ).rejects.toThrow(/already used the input request key/);
  });

  it("cancels a task and its report when the starter was removed before answering", async () => {
    const tenant = ctx("org_a", "user-a");
    const { service, events, terminated } = createService(tenant, {
      checkMembership: async () => false,
    });
    const reportId = "RPT-2025-REMOVED";
    await createSalesReportRun(tenant, reportId, 2025);
    await createTask(service, tenant, reportId);
    const access = { principal: principalFor(tenant) };

    await service.requestInput(
      reportId,
      SALES_TASK_CONFIRMATION_KEY,
      CONFIRMATION_REQUEST,
      "Waiting.",
    );
    expect(
      await service.store.update(
        reportId,
        { [SALES_TASK_CONFIRMATION_KEY]: { action: "accept", content: { confirm: true } } },
        access,
      ),
    ).toBe(true);

    expect(events).toHaveLength(0);
    expect(terminated).toEqual([reportId]);
    const task = await service.store.get(reportId, access);
    expect(task?.status).toBe("cancelled");
    expect(task?.statusMessage).toMatch(/no longer a member/);
    expect(reportRows.find((row) => row.report_id === reportId)?.status).toBe("cancelled");
  });

  it("cancels cooperatively and idempotently, terminating the Workflow once", async () => {
    const tenant = ctx("org_a", "user-a");
    const { service, terminated } = createService(tenant);
    const reportId = "RPT-2025-CANCEL";
    await createSalesReportRun(tenant, reportId, 2025);
    await createTask(service, tenant, reportId);
    const access = { principal: principalFor(tenant) };

    expect(await service.store.cancel(reportId, access)).toBe(true);
    expect(terminated).toEqual([reportId]);
    expect(await service.store.get(reportId, access)).toMatchObject({
      status: "cancelled",
      statusMessage: "Cancelled by the user.",
    });
    expect(reportRows.find((row) => row.report_id === reportId)?.status).toBe("cancelled");

    expect(await service.store.cancel(reportId, access)).toBe(true);
    expect(terminated).toEqual([reportId]);
  });

  it("fails closed for a different company or a different user in the same company", async () => {
    const alice = ctx("org_a", "user-a");
    const bobSameOrg = ctx("org_a", "user-b");
    const carolOtherOrg = ctx("org_b", "user-c");
    const reportId = "RPT-2025-PRIVATE";
    await createSalesReportRun(alice, reportId, 2025);
    const { service: aliceService, terminated: aliceTerminated } = createService(alice);
    await createTask(aliceService, alice, reportId);
    const aliceAccess = { principal: principalFor(alice) };
    await aliceService.requestInput(
      reportId,
      SALES_TASK_CONFIRMATION_KEY,
      CONFIRMATION_REQUEST,
      "Waiting.",
    );

    const { service: bobService, terminated: bobTerminated } = createService(bobSameOrg);
    const { service: carolService, terminated: carolTerminated } = createService(carolOtherOrg);
    for (const [service, access] of [
      [bobService, { principal: principalFor(bobSameOrg) }],
      [carolService, { principal: principalFor(carolOtherOrg) }],
    ] as const) {
      expect(await service.store.get(reportId, access)).toBeUndefined();
      expect(
        await service.store.update(
          reportId,
          { [SALES_TASK_CONFIRMATION_KEY]: { action: "accept", content: { confirm: true } } },
          access,
        ),
      ).toBe(false);
      expect(await service.store.cancel(reportId, access)).toBe(false);
    }
    expect(bobTerminated).toEqual([]);
    expect(carolTerminated).toEqual([]);
    expect(aliceTerminated).toEqual([]);
    expect((await aliceService.store.get(reportId, aliceAccess))?.status).toBe(
      "input_required",
    );
  });

  it("hides expired tasks and refuses to request input after expiry", async () => {
    const tenant = ctx("org_a", "user-a");
    let now = 1_000_000;
    const { service } = createService(tenant, { now: () => now });
    const reportId = "RPT-2025-EXPIRY";
    await createSalesReportRun(tenant, reportId, 2025);
    await createTask(service, tenant, reportId, { ttlMs: 1_000 });
    const access = { principal: principalFor(tenant) };

    expect(await service.store.get(reportId, access)).toBeDefined();
    now += 1_001;
    expect(await service.store.get(reportId, access)).toBeUndefined();
    expect(
      await service.requestInput(
        reportId,
        SALES_TASK_CONFIRMATION_KEY,
        CONFIRMATION_REQUEST,
        "Waiting.",
      ),
    ).toBe(false);
  });

  it("settles tasks as completed with a CallToolResult, failed with a JSON-RPC error, and tracks progress", async () => {
    const tenant = ctx("org_a", "user-a");
    const { service } = createService(tenant);
    const access = { principal: principalFor(tenant) };

    const completedId = "RPT-2025-DONE";
    await createSalesReportRun(tenant, completedId, 2025);
    await createTask(service, tenant, completedId);
    await service.progress(completedId, "Reading sales...");
    expect(await service.store.get(completedId, access)).toMatchObject({
      status: "working",
      statusMessage: "Reading sales...",
    });
    await service.complete(completedId, {
      content: [{ type: "text", text: "Report done." }],
      structuredContent: { reportId: completedId, totalRevenue: 55 },
    });
    expect(await service.store.get(completedId, access)).toMatchObject({
      status: "completed",
      result: {
        content: [{ type: "text", text: "Report done." }],
        structuredContent: { reportId: completedId, totalRevenue: 55 },
      },
    });

    const failedId = "RPT-2025-FAIL";
    await createSalesReportRun(tenant, failedId, 2025);
    await createTask(service, tenant, failedId);
    await service.fail(
      failedId,
      { code: -32603, message: "Something broke.", data: { step: "read" } },
      "Report failed.",
    );
    expect(await service.store.get(failedId, access)).toMatchObject({
      status: "failed",
      statusMessage: "Report failed.",
      error: {
        code: -32603,
        message: "Something broke.",
        data: { step: "read" },
      },
    });
  });
});

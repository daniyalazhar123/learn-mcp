import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  computeSalesReportTotals,
  computeSalesTotals,
  createSalesReportRun,
  getApprovableSalesReport,
  newSalesReportId,
  readSalesReport,
  readSalesReportPages,
  readYearSalesPages,
  resolveSalesReportPeriod,
  salesReportWorkflowParamsSchema,
  setSqlDriverForTesting,
  updateSalesReportState,
  type ManagedSqlClient,
  type SalesReportSummary,
  type SqlQueryResult,
  type TenantContext,
  type TenantDatabaseBinding,
} from "../src/server";
import { checkSalesReportAuthority } from "../src/index";

type ReportRecord = {
  org_id: string;
  report_id: string;
  user_id: string;
  year: number;
  status: string;
  current_step: string;
  summary: SalesReportSummary | null;
  approver_user_id: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
};

type SalesLine = {
  org_id: string;
  month: string;
  order_id: string;
  product_id: string;
  product_name: string;
  customer_id: string;
  customer_name: string;
  quantity: number;
  unit_price: number;
};

const reportRows: ReportRecord[] = [];
const salesLines: SalesLine[] = [];

function resetDb() {
  reportRows.length = 0;
  salesLines.length = 0;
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

        if (/INSERT INTO public\.sales_reports/i.test(sql)) {
          const orgId = String(values[0]);
          if (orgId !== tenantId) throw new Error("RLS WITH CHECK violation on sales_reports");
          const reportId = String(values[1]);
          const existing = reportRows.find(
            (row) => row.org_id === orgId && row.report_id === reportId,
          );
          if (!existing) {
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

        if (/UPDATE public\.sales_reports/i.test(sql)) {
          const orgId = String(values[0]);
          const reportId = String(values[1]);
          if (orgId !== tenantId) throw new Error("RLS WITH CHECK violation on sales_reports");
          const row = reportRows.find(
            (item) => item.org_id === orgId && item.report_id === reportId,
          );
          if (!row) return { rows: [], rowCount: 0 };
          row.status = String(values[2]);
          row.current_step = String(values[3]);
          if (values[4] !== null && values[4] !== undefined) {
            row.summary =
              typeof values[4] === "string"
                ? (JSON.parse(String(values[4])) as SalesReportSummary)
                : (values[4] as SalesReportSummary);
          }
          if (values[5] !== null && values[5] !== undefined) {
            row.approver_user_id = String(values[5]);
          }
          row.failure_reason = values[6] === null || values[6] === undefined ? null : String(values[6]);
          row.updated_at = new Date().toISOString();
          return { rows: [], rowCount: 1 };
        }

        if (/SELECT org_id, report_id, user_id, year, status, current_step/i.test(sql)) {
          const rows = reportRows.filter(
            (row) =>
              row.org_id === tenantId &&
              row.org_id === String(values[0]) &&
              row.report_id === String(values[1]),
          );
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        if (/FROM public\.orders o/i.test(sql)) {
          const orgId = String(values[0]);
          if (orgId !== tenantId) throw new Error("RLS violation while reading sales");
          const from = String(values[1]);
          const to = String(values[2]);
          const pageSize = Number(values[3]);
          const offset = Number(values[4]);
          const rows = salesLines
            .filter(
              (line) =>
                line.org_id === orgId &&
                `${line.month}-01` >= from &&
                `${line.month}-01` < to,
            )
            .sort(
              (a, b) =>
                a.month.localeCompare(b.month) ||
                a.order_id.localeCompare(b.order_id) ||
                a.product_id.localeCompare(b.product_id),
            )
            .slice(offset, offset + pageSize);
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }

        throw new Error(`Fake driver does not understand SQL: ${sql.slice(0, 120)}`);
      },
      async end() {},
    };
  };
}

function ctx(orgId: string, userId: string, role = "member"): TenantContext {
  return {
    orgId,
    orgName: `Org ${orgId}`,
    userId,
    email: `${userId}@example.com`,
    userName: userId,
    role,
    tier: "shared",
    databaseBinding: "HYPERDRIVE_SHARED",
    requestId: `req-${orgId}-${userId}`,
  };
}

beforeAll(() => {
  setSqlDriverForTesting(createFakeDriver());
});

afterAll(() => {
  setSqlDriverForTesting(null);
});

beforeEach(() => {
  resetDb();
  salesLines.push(
    {
      org_id: "org_a",
      month: "2025-01",
      order_id: "O-1",
      product_id: "P-1",
      product_name: "Widget",
      customer_id: "C-1",
      customer_name: "Acme",
      quantity: 2,
      unit_price: 10,
    },
    {
      org_id: "org_a",
      month: "2025-01",
      order_id: "O-1",
      product_id: "P-2",
      product_name: "Gadget",
      customer_id: "C-1",
      customer_name: "Acme",
      quantity: 1,
      unit_price: 5,
    },
    {
      org_id: "org_a",
      month: "2025-02",
      order_id: "O-2",
      product_id: "P-1",
      product_name: "Widget",
      customer_id: "C-2",
      customer_name: "Beta",
      quantity: 3,
      unit_price: 10,
    },
    {
      org_id: "org_b",
      month: "2025-01",
      order_id: "O-B",
      product_id: "P-9",
      product_name: "Secret",
      customer_id: "C-B",
      customer_name: "Other",
      quantity: 100,
      unit_price: 100,
    },
  );
});

describe("Step 13: year-end sales report Workflow helpers", () => {
  it("reads a year of sales in pages and computes totals by month, product, and customer", async () => {
    const orgA = ctx("org_a", "user-a");
    const aggregate = await readYearSalesPages(orgA, 2025, 1);

    expect(aggregate.orderCount).toBe(2);
    expect(aggregate.lineCount).toBe(3);
    expect(aggregate.totalUnits).toBe(6);
    expect(aggregate.totalRevenue).toBe(55);

    const summary = computeSalesTotals(aggregate, 2025);
    expect(summary.year).toBe(2025);
    expect(summary.byMonth).toHaveLength(12);
    expect(summary.byMonth[0]).toEqual({
      month: "2025-01",
      revenue: 25,
      units: 3,
      orderCount: 1,
    });
    expect(summary.byMonth[1]).toEqual({
      month: "2025-02",
      revenue: 30,
      units: 3,
      orderCount: 1,
    });
    expect(summary.byProduct[0]).toMatchObject({ productId: "P-1", revenue: 50, units: 5 });
    expect(summary.byCustomer.map((c) => c.customerId)).toEqual(["C-2", "C-1"]);
    expect(summary.byCustomer.find((c) => c.customerId === "C-1")?.revenue).toBe(25);
  });

  it("keeps report state transitions idempotent and tenant-scoped", async () => {
    const orgA = ctx("org_a", "user-a");
    const reportId = newSalesReportId(2025);

    await createSalesReportRun(orgA, reportId, 2025);
    await createSalesReportRun(orgA, reportId, 2025);
    expect(reportRows).toHaveLength(1);

    const summary = computeSalesTotals(await readYearSalesPages(orgA, 2025), 2025);
    await updateSalesReportState(orgA, reportId, {
      status: "awaiting_approval",
      currentStep: "awaiting_approval",
      summary,
    });
    await updateSalesReportState(orgA, reportId, {
      status: "awaiting_approval",
      currentStep: "awaiting_approval",
      summary,
    });

    const awaiting = await readSalesReport(orgA, reportId);
    expect(awaiting?.status).toBe("awaiting_approval");
    expect(awaiting?.summary?.totalRevenue).toBe(55);
    expect(reportRows).toHaveLength(1);

    await updateSalesReportState(orgA, reportId, {
      status: "published",
      currentStep: "published",
      approverUserId: "admin-a",
    });
    await updateSalesReportState(orgA, reportId, {
      status: "published",
      currentStep: "published",
      approverUserId: "admin-a",
    });

    const published = await readSalesReport(orgA, reportId);
    expect(published?.status).toBe("published");
    expect(published?.approverUserId).toBe("admin-a");
    expect(reportRows).toHaveLength(1);
  });

  it("allows publish only when the approver is still an admin and refuses a demoted approver", async () => {
    const params = {
      orgId: "org_a",
      userId: "starter-a",
      requestId: "req-authority",
    };

    const adminOk = await checkSalesReportAuthority(
      {} as D1Database,
      params,
      "approver-a",
      async (_db, _orgId, userId) =>
        ctx("org_a", userId, userId === "approver-a" ? "admin" : "member"),
    );
    expect(adminOk.ok).toBe(true);

    const demoted = await checkSalesReportAuthority(
      {} as D1Database,
      params,
      "approver-a",
      async (_db, _orgId, userId) =>
        ctx("org_a", userId, userId === "approver-a" ? "member" : "member"),
    );
    expect(demoted.ok).toBe(false);
    if (!demoted.ok) {
      expect(demoted.reason).toContain("no longer admin");
    }

    const removedStarter = await checkSalesReportAuthority(
      {} as D1Database,
      params,
      "approver-a",
      async () => null,
    );
    expect(removedStarter.ok).toBe(false);
    if (!removedStarter.ok) {
      expect(removedStarter.reason).toContain("starter is no longer a member");
    }
  });

  it("refuses another company's report for both status and approval", async () => {
    const orgA = ctx("org_a", "user-a");
    const orgB = ctx("org_b", "user-b", "admin");
    const reportId = newSalesReportId(2025);

    await createSalesReportRun(orgA, reportId, 2025);
    await updateSalesReportState(orgA, reportId, {
      status: "awaiting_approval",
      currentStep: "awaiting_approval",
      summary: computeSalesTotals(await readYearSalesPages(orgA, 2025), 2025),
    });

    expect(await readSalesReport(orgB, reportId)).toBeNull();
    const approvableForB = await getApprovableSalesReport(orgB, reportId);
    expect(approvableForB.ok).toBe(false);
    if (!approvableForB.ok) {
      expect(approvableForB.reason).toBe("Report not found.");
    }

    const approvableForA = await getApprovableSalesReport(orgA, reportId);
    expect(approvableForA.ok).toBe(true);
  });
});

describe("Step 14: sales report month ranges", () => {
  it("resolves whole-year and month-range periods and enforces explicit range rules", () => {
    const year = resolveSalesReportPeriod({ year: 2025 });
    expect(year).toMatchObject({
      startMonth: "2025-01",
      endMonth: "2025-12",
      startYear: 2025,
      monthCount: 12,
      explicitRange: false,
    });
    expect(year.months).toHaveLength(12);

    const range = resolveSalesReportPeriod({
      startMonth: "2024-11",
      endMonth: "2025-02",
    });
    expect(range).toMatchObject({
      startMonth: "2024-11",
      endMonth: "2025-02",
      startYear: 2024,
      monthCount: 4,
      explicitRange: true,
    });
    expect(range.months).toEqual(["2024-11", "2024-12", "2025-01", "2025-02"]);

    const maxRange = resolveSalesReportPeriod({
      startMonth: "2020-01",
      endMonth: "2024-12",
    });
    expect(maxRange.monthCount).toBe(60);

    expect(() =>
      resolveSalesReportPeriod({ startMonth: "2020-01", endMonth: "2025-01" }),
    ).toThrow(/limited to 60 months/);
    expect(() =>
      resolveSalesReportPeriod({ year: 2025, startMonth: "2025-01", endMonth: "2025-03" }),
    ).toThrow(/either year or startMonth\/endMonth/);
    expect(() => resolveSalesReportPeriod({ year: 2025, startMonth: "2025-01" })).toThrow(
      /either year or startMonth\/endMonth/,
    );
    expect(() => resolveSalesReportPeriod({ startMonth: "2025-01" })).toThrow(
      /both startMonth and endMonth/,
    );
    expect(() =>
      resolveSalesReportPeriod({ startMonth: "2025-03", endMonth: "2025-01" }),
    ).toThrow(/must not be before/);
  });

  it("reads and summarizes only the requested month range, filling missing months with zero", async () => {
    const orgA = ctx("org_a", "user-a");
    const orgB = ctx("org_b", "user-b");
    const period = resolveSalesReportPeriod({
      startMonth: "2025-01",
      endMonth: "2025-03",
    });

    const aggregate = await readSalesReportPages(orgA, period, 1);
    expect(aggregate.orderCount).toBe(2);
    expect(aggregate.lineCount).toBe(3);
    expect(aggregate.totalUnits).toBe(6);
    expect(aggregate.totalRevenue).toBe(55);

    const summary = computeSalesReportTotals(aggregate, period);
    expect(summary).toMatchObject({
      year: 2025,
      periodStart: "2025-01",
      periodEnd: "2025-03",
      orderCount: 2,
      totalRevenue: 55,
    });
    expect(summary.byMonth.map((month) => month.month)).toEqual([
      "2025-01",
      "2025-02",
      "2025-03",
    ]);
    expect(summary.byMonth[2]).toEqual({
      month: "2025-03",
      revenue: 0,
      units: 0,
      orderCount: 0,
    });

    const otherTenant = await readSalesReportPages(orgB, period, 1);
    expect(otherTenant.totalRevenue).toBe(10000);
    expect(otherTenant.orderCount).toBe(1);
  });

  it("accepts task-mode Workflow params with a month range and rejects malformed shapes", () => {
    const parsed = salesReportWorkflowParamsSchema.parse({
      orgId: "org_a",
      userId: "user-a",
      requestId: "req-task",
      reportId: "RPT-2024-ABC",
      year: 2024,
      startMonth: "2024-11",
      endMonth: "2025-02",
      mode: "task",
    });
    expect(parsed.mode).toBe("task");
    expect(parsed.startMonth).toBe("2024-11");

    expect(() =>
      salesReportWorkflowParamsSchema.parse({
        orgId: "org_a",
        userId: "user-a",
        requestId: "req-task",
        reportId: "RPT-2024-ABC",
        year: 2024,
        startMonth: "2024-13",
        mode: "task",
      }),
    ).toThrow();
  });
});

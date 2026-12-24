import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react";
import {
  extractToolPayload,
  formatMoney,
  type ToolResultLike,
} from "../shared/mcp-helpers";
import { safeAreaPadding } from "../shared/theme";

interface TaskHandlePayload {
  resultType?: string;
  taskId?: string;
  status?: string;
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  ttlMs?: number | null;
  pollIntervalMs?: number;
}

interface ReportSummaryPayload {
  year: number;
  periodStart?: string;
  periodEnd?: string;
  currency: string;
  orderCount: number;
  lineCount: number;
  totalUnits: number;
  totalRevenue: number;
}

interface ReportStatusPayload {
  organizationName: string;
  reportId: string;
  year: number;
  status: string;
  currentStep: string;
  summary: ReportSummaryPayload | null;
  failureReason: string | null;
  updatedAt: string;
}

const TERMINAL_REPORT_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "refused",
  "expired",
  "published",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readTaskHandle(value: unknown): TaskHandlePayload | null {
  const record = asRecord(value);
  if (!record) return null;
  if (typeof record.taskId !== "string" || !record.taskId.trim()) return null;
  return {
    ...(typeof record.resultType === "string"
      ? { resultType: record.resultType }
      : {}),
    taskId: record.taskId,
    ...(typeof record.status === "string" ? { status: record.status } : {}),
    ...(typeof record.statusMessage === "string"
      ? { statusMessage: record.statusMessage }
      : {}),
    ...(typeof record.createdAt === "string"
      ? { createdAt: record.createdAt }
      : {}),
    ...(typeof record.lastUpdatedAt === "string"
      ? { lastUpdatedAt: record.lastUpdatedAt }
      : {}),
    ...(typeof record.ttlMs === "number" || record.ttlMs === null
      ? { ttlMs: record.ttlMs as number | null }
      : {}),
    ...(typeof record.pollIntervalMs === "number"
      ? { pollIntervalMs: record.pollIntervalMs }
      : {}),
  };
}

function extractTaskHandle(result: ToolResultLike | null | undefined): TaskHandlePayload | null {
  if (!result) return null;
  const structured = readTaskHandle(result.structuredContent);
  if (structured) return structured;

  const direct = readTaskHandle(result);
  if (direct) return direct;

  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item?.type !== "text" || typeof item.text !== "string") continue;
      try {
        const parsed = readTaskHandle(JSON.parse(item.text) as unknown);
        if (parsed) return parsed;
      } catch {
        // Not JSON; ignore non-data text blocks.
      }
    }
  }
  return null;
}

function statusLabel(status: string): string {
  switch (status) {
    case "working":
    case "running":
    case "queued":
      return "Working";
    case "input_required":
    case "awaiting_confirmation":
      return "Needs confirmation";
    case "awaiting_approval":
      return "Awaiting approval";
    case "completed":
    case "published":
      return "Completed";
    case "failed":
    case "refused":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "expired":
      return "Expired";
    default:
      return status.replaceAll("_", " ");
  }
}

function badgeClass(status: string): string {
  if (status === "completed" || status === "published") return "sr-badge sr-badge-completed";
  if (status === "failed" || status === "refused" || status === "expired") {
    return "sr-badge sr-badge-cancelled";
  }
  if (status === "cancelled") return "sr-badge sr-badge-cancelled";
  return "sr-badge sr-badge-pending";
}

function periodLabel(
  report: ReportStatusPayload | null,
  hint: string | null,
): string {
  if (report?.summary?.periodStart && report.summary.periodEnd) {
    return `${report.summary.periodStart} to ${report.summary.periodEnd}`;
  }
  if (report) return String(report.year);
  return hint ?? "Sales report";
}

function TaskStatusApp() {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);
  const [task, setTask] = useState<TaskHandlePayload | null>(null);
  const [report, setReport] = useState<ReportStatusPayload | null>(null);
  const [periodHint, setPeriodHint] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: "StockroomTaskStatus", version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = (input) => {
        const args = asRecord(input.arguments) ?? {};
        if (typeof args.year === "number") {
          setPeriodHint(String(args.year));
        } else if (typeof args.startMonth === "string" && typeof args.endMonth === "string") {
          setPeriodHint(`${args.startMonth} to ${args.endMonth}`);
        }
      };

      createdApp.ontoolresult = (result) => {
        const handle = extractTaskHandle(result as ToolResultLike);
        if (handle) {
          setTask(handle);
          setReport(null);
          setError(null);
          return;
        }
        const parsed = extractToolPayload<ReportStatusPayload>(result as ToolResultLike);
        if (parsed.error) {
          setError(parsed.error);
          return;
        }
        if (parsed.data) {
          setReport(parsed.data);
          setError(null);
        }
      };

      createdApp.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...prev, ...ctx }));
      };

      createdApp.onerror = (err) => {
        setError(err instanceof Error ? err.message : String(err));
      };
    },
  });

  useHostStyles(app, hostContext ?? app?.getHostContext());
  const theme = useDocumentTheme();

  const fetchReport = useCallback(
    async (reportId: string) => {
      if (!app) return;
      setRefreshing(true);
      try {
        const res = await app.callServerTool({
          name: "get_report_status",
          arguments: { reportId },
        });
        const parsed = extractToolPayload<ReportStatusPayload>(res);
        if (parsed.error || !parsed.data) {
          setError(parsed.error ?? "Could not read the report status.");
          return;
        }
        setReport(parsed.data);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not reach the server.");
      } finally {
        setRefreshing(false);
      }
    },
    [app],
  );

  useEffect(() => {
    const taskId = task?.taskId;
    if (!app || !taskId) return;

    void fetchReport(taskId);

    const currentStatus = report ? report.status : task?.status ?? "";
    if (TERMINAL_REPORT_STATUSES.has(currentStatus)) return;

    const suggested = task?.pollIntervalMs ?? 5_000;
    const intervalMs = Math.min(15_000, Math.max(2_000, suggested));
    const timer = window.setInterval(() => {
      void fetchReport(taskId);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [app, task?.taskId, task?.status, task?.pollIntervalMs, report?.status, fetchReport]);

  const padding = safeAreaPadding(hostContext?.safeAreaInsets);

  if (connectError) {
    return (
      <main className="sr-root" style={padding} data-theme={theme}>
        <div className="sr-alert sr-alert-error" role="alert">
          Could not connect to host: {connectError.message}
        </div>
      </main>
    );
  }

  const status = report?.status ?? task?.status ?? "working";
  const summary = report?.summary ?? null;
  const period = periodLabel(report, periodHint);
  const waitingForConfirmation = status === "awaiting_confirmation" || status === "input_required";
  const failure = report?.failureReason ?? null;

  return (
    <main className="sr-root" style={padding} data-theme={theme}>
      <header className="sr-header">
        <div>
          <h1 className="sr-title">
            Sales report task{report?.organizationName ? ` — ${report.organizationName}` : ""}
          </h1>
          <p className="sr-subtitle">
            {task
              ? `Task ${task.taskId} • ${period}`
              : isConnected
                ? "Waiting for task handle..."
                : "Connecting to host..."}
          </p>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span className={badgeClass(status)}>{statusLabel(status)}</span>
          <button
            type="button"
            className="sr-btn sr-btn-sm"
            disabled={!isConnected || !task || refreshing}
            onClick={() => {
              if (task?.taskId) void fetchReport(task.taskId);
            }}
          >
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </header>

      {error ? (
        <div className="sr-alert sr-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {!task ? (
        <div className="sr-empty">
          {isConnected
            ? "No task handle yet. Ask for a sales report to start one."
            : "Connecting to host..."}
        </div>
      ) : (
        <>
          <div className="sr-card">
            <div className="sr-kpi-label">Current step</div>
            <div style={{ fontWeight: 600, marginTop: 4 }}>
              {report?.currentStep ?? task.statusMessage ?? "starting"}
            </div>
            {task.statusMessage && report?.currentStep !== task.statusMessage ? (
              <p className="sr-subtitle" style={{ marginTop: 6 }}>
                {task.statusMessage}
              </p>
            ) : null}
            {waitingForConfirmation ? (
              <div className="sr-alert sr-alert-success" style={{ marginTop: 10 }}>
                This long report needs your confirmation. Answer the confirmation form in the
                conversation; the task resumes automatically after the host sends your answer.
              </div>
            ) : null}
            {failure ? (
              <div className="sr-alert sr-alert-error" role="alert" style={{ marginTop: 10 }}>
                {failure}
              </div>
            ) : null}
          </div>

          {summary ? (
            <div className="sr-kpi-grid" style={{ marginTop: 12 }}>
              <div className="sr-kpi">
                <div className="sr-kpi-label">Total revenue</div>
                <div className="sr-kpi-value">
                  {formatMoney(summary.totalRevenue, summary.currency)}
                </div>
              </div>
              <div className="sr-kpi">
                <div className="sr-kpi-label">Orders</div>
                <div className="sr-kpi-value">{summary.orderCount}</div>
              </div>
              <div className="sr-kpi">
                <div className="sr-kpi-label">Units sold</div>
                <div className="sr-kpi-value">{summary.totalUnits}</div>
              </div>
              <div className="sr-kpi">
                <div className="sr-kpi-label">Line items</div>
                <div className="sr-kpi-value">{summary.lineCount}</div>
              </div>
            </div>
          ) : null}

          <footer className="sr-footer">
            <span>
              {report
                ? `Report ${report.reportId} • updated ${report.updatedAt}`
                : "Polling the durable report status..."}
            </span>
          </footer>
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatusApp />);

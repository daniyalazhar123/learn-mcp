import { useCallback, useState } from "react";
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
  type OrderStatus,
  type SalesBucket,
  type SalesGroupBy,
  type SalesSummaryPayload,
} from "../shared/mcp-helpers";
import { safeAreaPadding } from "../shared/theme";

const GROUP_OPTIONS: Array<{ label: string; value: SalesGroupBy }> = [
  { label: "By Month", value: "month" },
  { label: "By Product", value: "product" },
  { label: "By Customer", value: "customer" },
];

const STATUS_FILTERS: Array<{ label: string; value: OrderStatus | "default" }> = [
  { label: "Completed & Shipped", value: "default" },
  { label: "Completed", value: "completed" },
  { label: "Shipped", value: "shipped" },
  { label: "Pending", value: "pending" },
];

function SalesChartApp() {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);
  const [payload, setPayload] = useState<SalesSummaryPayload | null>(null);
  const [groupBy, setGroupBy] = useState<SalesGroupBy>("month");
  const [statusFilter, setStatusFilter] = useState<OrderStatus | "default">("default");
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [activeBucket, setActiveBucket] = useState<SalesBucket | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: "StockroomSalesChart", version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = (input) => {
        const args = (input.arguments ?? {}) as Record<string, unknown>;
        if (args.groupBy === "month" || args.groupBy === "product" || args.groupBy === "customer") {
          setGroupBy(args.groupBy);
        }
        if (
          args.status === "completed" ||
          args.status === "shipped" ||
          args.status === "pending" ||
          args.status === "cancelled"
        ) {
          setStatusFilter(args.status);
        } else {
          setStatusFilter("default");
        }
      };

      createdApp.ontoolresult = (result) => {
        const parsed = extractToolPayload<SalesSummaryPayload>(result);
        if (parsed.error) {
          setError(parsed.error);
          return;
        }
        if (parsed.data) {
          setPayload(parsed.data);
          setGroupBy(parsed.data.groupBy);
          setActiveBucket(parsed.data.buckets[0] ?? null);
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

  const reloadSummary = useCallback(
    async (nextGroupBy: SalesGroupBy, nextStatus: OrderStatus | "default") => {
      if (!app) return;
      setLoading(true);
      setError(null);
      setNotice(null);
      try {
        const args: Record<string, unknown> = { groupBy: nextGroupBy, limit: 12 };
        if (nextStatus !== "default") args.status = nextStatus;

        const res = await app.callServerTool({
          name: "get_sales_summary",
          arguments: args,
        });
        const parsed = extractToolPayload<SalesSummaryPayload>(res);
        if (parsed.error || !parsed.data) {
          setError(parsed.error ?? "Failed to load sales summary.");
          return;
        }
        setGroupBy(parsed.data.groupBy);
        setStatusFilter(nextStatus);
        setPayload(parsed.data);
        setActiveBucket(parsed.data.buckets[0] ?? null);

        await app
          .updateModelContext({
            content: [
              {
                type: "text",
                text: `SalesChart updated for ${parsed.data.organizationName}: grouped by ${parsed.data.groupBy}, status=${nextStatus}, total revenue ${parsed.data.grandTotalRevenue.toFixed(2)} across ${parsed.data.totalOrders} orders.`,
              },
            ],
          })
          .catch(() => {});
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not reach server.");
      } finally {
        setLoading(false);
      }
    },
    [app],
  );

  const drillIntoBucket = useCallback(
    async (bucket: SalesBucket) => {
      if (!app) return;
      try {
        const prompt =
          groupBy === "customer"
            ? `Show orders for customer ${bucket.key} (${bucket.label}).`
            : groupBy === "product"
              ? `Show orders containing product ${bucket.key} (${bucket.label}).`
              : `Show orders placed in month ${bucket.key}.`;
        await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: prompt }],
        });
        setNotice(`Asked chat to drill into ${bucket.label}.`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not send message to host.");
      }
    },
    [app, groupBy],
  );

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

  const buckets = payload?.buckets ?? [];
  const maxRevenue = Math.max(...buckets.map((b) => b.revenue), 1);
  const totalUnits = buckets.reduce((sum, b) => sum + b.unitsSold, 0);

  // Accessible responsive inline SVG horizontal bar chart (zero CDN libraries).
  const rowHeight = 36;
  const labelWidth = 148;
  const valueWidth = 94;
  const barAreaWidth = 280;
  const svgWidth = labelWidth + barAreaWidth + valueWidth + 16;
  const svgHeight = Math.max(buckets.length * rowHeight + 12, 60);

  return (
    <main className="sr-root" style={padding} data-theme={theme}>
      <header className="sr-header">
        <div>
          <h1 className="sr-title">
            Sales Summary{payload?.organizationName ? ` — ${payload.organizationName}` : ""}
          </h1>
          <p className="sr-subtitle">
            {payload
              ? `Grouped by ${payload.groupBy} · click any bar to inspect`
              : isConnected
                ? "Waiting for sales summary..."
                : "Connecting to host..."}
          </p>
        </div>
        <span className="sr-badge">Company-scoped</span>
      </header>

      <div className="sr-toolbar" role="group" aria-label="Group sales by dimension">
        {GROUP_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`sr-btn sr-btn-sm ${groupBy === opt.value ? "sr-btn-active" : ""}`}
            aria-pressed={groupBy === opt.value}
            disabled={!isConnected || loading}
            onClick={() => void reloadSummary(opt.value, statusFilter)}
          >
            {opt.label}
          </button>
        ))}
        <select
          aria-label="Filter sales by order status"
          className="sr-select"
          style={{ width: "auto", padding: "4px 8px", fontSize: 12 }}
          value={statusFilter}
          disabled={!isConnected || loading}
          onChange={(e) =>
            void reloadSummary(groupBy, e.target.value as OrderStatus | "default")
          }
        >
          {STATUS_FILTERS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <div className="sr-alert sr-alert-error" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <div className="sr-alert sr-alert-success" role="status">
          {notice}
        </div>
      )}

      {payload && (
        <section className="sr-kpi-grid" aria-label="Sales key metrics">
          <div className="sr-kpi">
            <div className="sr-kpi-label">Total Revenue</div>
            <div className="sr-kpi-value">{formatMoney(payload.grandTotalRevenue)}</div>
          </div>
          <div className="sr-kpi">
            <div className="sr-kpi-label">Orders</div>
            <div className="sr-kpi-value">{payload.totalOrders}</div>
          </div>
          <div className="sr-kpi">
            <div className="sr-kpi-label">Units Sold</div>
            <div className="sr-kpi-value">{totalUnits}</div>
          </div>
        </section>
      )}

      {payload && buckets.length === 0 ? (
        <div className="sr-card sr-empty">
          No sales matching those filters for {payload.organizationName}.
        </div>
      ) : payload ? (
        <div className="sr-card">
          <svg
            role="img"
            aria-label={`Sales revenue bar chart by ${payload.groupBy} for ${payload.organizationName}`}
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            style={{ width: "100%", height: "auto", display: "block" }}
          >
            {buckets.map((bucket, index) => {
              const y = index * rowHeight + 6;
              const barW = Math.max(4, Math.round((bucket.revenue / maxRevenue) * barAreaWidth));
              const isSelected = activeBucket?.key === bucket.key;
              const shortLabel =
                bucket.label.length > 20 ? `${bucket.label.slice(0, 19)}…` : bucket.label;
              return (
                <g
                  key={bucket.key}
                  transform={`translate(0, ${y})`}
                  tabIndex={0}
                  role="button"
                  aria-label={`${bucket.label}: ${formatMoney(bucket.revenue)}, ${bucket.orderCount} orders, ${bucket.unitsSold} units`}
                  style={{ cursor: "pointer" }}
                  onClick={() => setActiveBucket(bucket)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setActiveBucket(bucket);
                    }
                  }}
                >
                  <text
                    x={labelWidth - 8}
                    y={18}
                    textAnchor="end"
                    fontSize="12"
                    fill="var(--sr-text)"
                    fontWeight={isSelected ? "650" : "450"}
                  >
                    {shortLabel}
                  </text>
                  <rect
                    x={labelWidth}
                    y={4}
                    width={barAreaWidth}
                    height={20}
                    rx={5}
                    fill="var(--sr-surface-hover)"
                  />
                  <rect
                    x={labelWidth}
                    y={4}
                    width={barW}
                    height={20}
                    rx={5}
                    fill="var(--sr-accent)"
                    opacity={isSelected ? 1 : 0.82}
                  />
                  <text
                    x={labelWidth + barAreaWidth + 8}
                    y={18}
                    fontSize="12"
                    fontWeight="600"
                    fill="var(--sr-text)"
                  >
                    {formatMoney(bucket.revenue)}
                  </text>
                </g>
              );
            })}
          </svg>

          {activeBucket && (
            <div className="sr-footer" style={{ borderTop: "1px solid var(--sr-border)", paddingTop: 10 }}>
              <div>
                <strong>{activeBucket.label}</strong>{" "}
                <span className="sr-mono">({activeBucket.key})</span> ·{" "}
                {activeBucket.orderCount} order(s) · {activeBucket.unitsSold} unit(s) ·{" "}
                {formatMoney(activeBucket.revenue)}
              </div>
              <button
                type="button"
                className="sr-btn sr-btn-sm sr-btn-primary"
                disabled={!isConnected}
                onClick={() => void drillIntoBucket(activeBucket)}
              >
                View matching orders in chat
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="sr-card sr-empty">Loading sales chart...</div>
      )}
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<SalesChartApp />);
}

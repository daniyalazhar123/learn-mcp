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
  type ListOrdersPayload,
  type OrderDetail,
  type OrderDetailPayload,
  type OrderStatus,
} from "../shared/mcp-helpers";
import { safeAreaPadding } from "../shared/theme";

const STATUS_OPTIONS: Array<{ label: string; value: OrderStatus | "all" }> = [
  { label: "All", value: "all" },
  { label: "Completed", value: "completed" },
  { label: "Shipped", value: "shipped" },
  { label: "Pending", value: "pending" },
  { label: "Cancelled", value: "cancelled" },
];

function OrdersTableApp() {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);
  const [payload, setPayload] = useState<ListOrdersPayload | null>(null);
  const [statusFilter, setStatusFilter] = useState<OrderStatus | "all">("all");
  const [pageLimit, setPageLimit] = useState<number>(10);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetail | null>(null);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: "StockroomOrdersTable", version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = (input) => {
        const args = (input.arguments ?? {}) as Record<string, unknown>;
        if (
          args.status === "completed" ||
          args.status === "shipped" ||
          args.status === "pending" ||
          args.status === "cancelled"
        ) {
          setStatusFilter(args.status);
        } else {
          setStatusFilter("all");
        }
        if (typeof args.limit === "number" && args.limit >= 1 && args.limit <= 50) {
          setPageLimit(args.limit);
        }
      };

      createdApp.ontoolresult = (result) => {
        const parsed = extractToolPayload<ListOrdersPayload>(result);
        if (parsed.error) {
          setError(parsed.error);
          return;
        }
        if (parsed.data) {
          setPayload(parsed.data);
          setError(null);
          setSelectedOrder(null);
          setDetailError(null);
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

  const fetchOrders = useCallback(
    async (nextStatus: OrderStatus | "all", cursor?: string) => {
      if (!app) return;
      setLoading(true);
      setError(null);
      setNotice(null);
      try {
        const args: Record<string, unknown> = { limit: pageLimit };
        if (nextStatus !== "all") args.status = nextStatus;
        if (cursor) args.cursor = cursor;

        const res = await app.callServerTool({ name: "list_orders", arguments: args });
        const parsed = extractToolPayload<ListOrdersPayload>(res);
        if (parsed.error || !parsed.data) {
          setError(parsed.error ?? "Failed to load orders.");
          return;
        }
        setStatusFilter(nextStatus);
        setPayload(parsed.data);
        setSelectedOrder(null);
        setDetailError(null);

        await app
          .updateModelContext({
            content: [
              {
                type: "text",
                text: `OrdersTable now showing ${parsed.data.orders.length} order(s) for ${parsed.data.organizationName} (status filter: ${nextStatus}${cursor ? ", next page" : ""}).`,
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
    [app, pageLimit],
  );

  const inspectOrder = useCallback(
    async (orderId: string) => {
      if (!app) return;
      if (selectedOrder?.orderId === orderId) {
        setSelectedOrder(null);
        setDetailError(null);
        return;
      }
      setDetailLoadingId(orderId);
      setDetailError(null);
      try {
        const res = await app.callServerTool({
          name: "get_order",
          arguments: { orderId },
        });
        const parsed = extractToolPayload<OrderDetailPayload>(res);
        if (parsed.error || !parsed.data) {
          setDetailError(parsed.error ?? "Order not found.");
          return;
        }
        setSelectedOrder(parsed.data.order);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : "Could not load order details.");
      } finally {
        setDetailLoadingId(null);
      }
    },
    [app, selectedOrder],
  );

  const askAboutOrder = useCallback(
    async (orderId: string) => {
      if (!app) return;
      try {
        await app.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `Summarize order ${orderId} and highlight any notable items or status details.`,
            },
          ],
        });
        setNotice(`Sent order ${orderId} to the conversation.`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not send message to host.");
      }
    },
    [app],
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

  return (
    <main className="sr-root" style={padding} data-theme={theme}>
      <header className="sr-header">
        <div>
          <h1 className="sr-title">
            Orders{payload?.organizationName ? ` — ${payload.organizationName}` : ""}
          </h1>
          <p className="sr-subtitle">
            {payload
              ? `Showing ${payload.pageCount} order(s)${payload.hasMore ? " (more pages available)" : ""}`
              : isConnected
                ? "Waiting for order results..."
                : "Connecting to host..."}
          </p>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span className="sr-badge">Company-scoped</span>
          <button
            type="button"
            className="sr-btn sr-btn-sm"
            disabled={!isConnected || loading}
            onClick={() => void fetchOrders(statusFilter)}
          >
            {loading ? "Loading..." : "Refresh"}
          </button>
        </div>
      </header>

      <div className="sr-toolbar" role="group" aria-label="Filter orders by status">
        {STATUS_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`sr-btn sr-btn-sm ${statusFilter === opt.value ? "sr-btn-active" : ""}`}
            aria-pressed={statusFilter === opt.value}
            disabled={!isConnected || loading}
            onClick={() => void fetchOrders(opt.value)}
          >
            {opt.label}
          </button>
        ))}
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

      {payload && payload.orders.length === 0 ? (
        <div className="sr-card sr-empty">
          No matching orders found for {payload.organizationName}.
        </div>
      ) : payload ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">Status</th>
                <th scope="col" className="sr-num">Units</th>
                <th scope="col" className="sr-num">Total</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {payload.orders.map((order) => (
                <tr key={order.orderId}>
                  <td className="sr-mono">{order.orderId}</td>
                  <td>{order.orderDate}</td>
                  <td>
                    <div>{order.customerName}</div>
                    <div className="sr-subtitle">{order.customerCity}</div>
                  </td>
                  <td>
                    <span className={`sr-badge sr-badge-${order.status}`}>
                      {order.status}
                    </span>
                  </td>
                  <td className="sr-num">{order.totalUnits}</td>
                  <td className="sr-num">{formatMoney(order.orderTotal)}</td>
                  <td>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="sr-btn sr-btn-sm"
                        disabled={detailLoadingId === order.orderId}
                        onClick={() => void inspectOrder(order.orderId)}
                      >
                        {detailLoadingId === order.orderId
                          ? "..."
                          : selectedOrder?.orderId === order.orderId
                            ? "Hide"
                            : "Details"}
                      </button>
                      <button
                        type="button"
                        className="sr-btn sr-btn-sm"
                        onClick={() => void askAboutOrder(order.orderId)}
                      >
                        Ask
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="sr-card sr-empty">Loading company orders...</div>
      )}

      {detailError && (
        <div className="sr-alert sr-alert-error" role="alert" style={{ marginTop: 10 }}>
          {detailError}
        </div>
      )}

      {selectedOrder && (
        <section className="sr-card" aria-label={`Order ${selectedOrder.orderId} details`} style={{ marginTop: 12 }}>
          <div className="sr-header" style={{ marginBottom: 8 }}>
            <div>
              <h2 className="sr-title">
                Order <span className="sr-mono">{selectedOrder.orderId}</span>
              </h2>
              <p className="sr-subtitle">
                {selectedOrder.customerName} ({selectedOrder.customerCity}) · {selectedOrder.customerEmail}
              </p>
            </div>
            <button
              type="button"
              className="sr-btn sr-btn-sm"
              onClick={() => setSelectedOrder(null)}
            >
              Close
            </button>
          </div>
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">SKU</th>
                  <th scope="col">Product</th>
                  <th scope="col" className="sr-num">Qty</th>
                  <th scope="col" className="sr-num">Unit Price</th>
                  <th scope="col" className="sr-num">Line Total</th>
                </tr>
              </thead>
              <tbody>
                {selectedOrder.items.map((item) => (
                  <tr key={item.lineNumber}>
                    <td>{item.lineNumber}</td>
                    <td className="sr-mono">{item.productId}</td>
                    <td>{item.productName}</td>
                    <td className="sr-num">{item.quantity}</td>
                    <td className="sr-num">{formatMoney(item.unitPrice)}</td>
                    <td className="sr-num">{formatMoney(item.lineTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {payload && (
        <footer className="sr-footer">
          <span>Filter: {statusFilter}</span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="sr-btn sr-btn-sm"
              disabled={!isConnected || loading}
              onClick={() => void fetchOrders(statusFilter)}
            >
              First page
            </button>
            {payload.hasMore && payload.nextCursor && (
              <button
                type="button"
                className="sr-btn sr-btn-sm sr-btn-primary"
                disabled={!isConnected || loading}
                onClick={() => void fetchOrders(statusFilter, payload.nextCursor ?? undefined)}
              >
                Next page →
              </button>
            )}
          </div>
        </footer>
      )}
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrdersTableApp />);
}

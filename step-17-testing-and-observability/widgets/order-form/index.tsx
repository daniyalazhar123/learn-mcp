import { type FormEvent, useCallback, useMemo, useState } from "react";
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
  type CreateOrderPayload,
  type OrderDetail,
  type OrderFormInitPayload,
} from "../shared/mcp-helpers";
import { safeAreaPadding } from "../shared/theme";

interface LineDraft {
  id: number;
  productId: string;
  quantity: number;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function OrderFormApp() {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);
  const [initData, setInitData] = useState<OrderFormInitPayload | null>(null);
  const [customerId, setCustomerId] = useState<string>("");
  const [orderDate, setOrderDate] = useState<string>(todayUtc);
  const [status, setStatus] = useState<"pending" | "completed" | "shipped">("pending");
  const [lines, setLines] = useState<LineDraft[]>([{ id: 1, productId: "", quantity: 1 }]);
  const [nextLineId, setNextLineId] = useState<number>(2);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<OrderDetail | null>(null);
  const [sharedNotice, setSharedNotice] = useState<string | null>(null);

  const applyInitPayload = useCallback((data: OrderFormInitPayload) => {
    setInitData(data);
    setCustomerId(data.defaultCustomerId ?? data.customers[0]?.customerId ?? "");
    setStatus(data.defaultStatus ?? "pending");
    const firstSku = data.products[0]?.productId ?? "";
    setLines([{ id: 1, productId: firstSku, quantity: 1 }]);
    setNextLineId(2);
    setCreatedOrder(null);
    setError(null);
    setSharedNotice(null);
  }, []);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: "StockroomOrderForm", version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        const parsed = extractToolPayload<OrderFormInitPayload>(result);
        if (parsed.error) {
          setError(parsed.error);
          return;
        }
        if (parsed.data) {
          applyInitPayload(parsed.data);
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

  const productMap = useMemo(() => {
    const map = new Map<string, { name: string; catalogPrice: number }>();
    for (const product of initData?.products ?? []) {
      map.set(product.productId, { name: product.name, catalogPrice: product.catalogPrice });
    }
    return map;
  }, [initData]);

  const estimatedTotal = useMemo(() => {
    let total = 0;
    for (const line of lines) {
      const product = productMap.get(line.productId);
      if (product && Number.isFinite(line.quantity) && line.quantity > 0) {
        total += product.catalogPrice * line.quantity;
      }
    }
    return Math.round(total * 100) / 100;
  }, [lines, productMap]);

  const addLine = () => {
    if (lines.length >= 25) return;
    const defaultSku = initData?.products[0]?.productId ?? "";
    setLines((prev) => [...prev, { id: nextLineId, productId: defaultSku, quantity: 1 }]);
    setNextLineId((n) => n + 1);
  };

  const removeLine = (id: number) => {
    setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.id !== id) : prev));
  };

  const updateLine = (id: number, patch: Partial<Pick<LineDraft, "productId" | "quantity">>) => {
    setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!app) return;
    setError(null);
    setSharedNotice(null);

    if (!customerId.trim()) {
      setError("Please select a customer.");
      return;
    }

    const validItems = lines.map((l) => ({
      productId: l.productId.trim(),
      quantity: Math.trunc(l.quantity),
    }));
    if (
      validItems.length === 0 ||
      validItems.some((item) => !item.productId || !Number.isInteger(item.quantity) || item.quantity < 1)
    ) {
      setError("Each line item must specify a product and a positive whole-number quantity.");
      return;
    }

    setSubmitting(true);
    try {
      // Calls the server's transactional create_order tool back through the host.
      // The server re-verifies the OAuth token and company membership on every call.
      const res = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId,
          orderDate,
          status,
          items: validItems,
        },
      });
      const parsed = extractToolPayload<CreateOrderPayload>(res);
      if (parsed.error || !parsed.data) {
        setError(parsed.error ?? "Order could not be created.");
        return;
      }

      const order = parsed.data.order;
      setCreatedOrder(order);

      await app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `User submitted OrderForm and created order ${order.orderId} (${order.status}, ${order.orderDate}) for ${order.customerName} in ${parsed.data.organizationName}: ${order.lineCount} line(s), ${order.totalUnits} unit(s), total ${order.orderTotal.toFixed(2)}.`,
            },
          ],
        })
        .catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not submit order to server.");
    } finally {
      setSubmitting(false);
    }
  };

  const shareInChat = async () => {
    if (!app || !createdOrder) return;
    try {
      await app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `I just created order ${createdOrder.orderId} for ${createdOrder.customerName} (total ${formatMoney(createdOrder.orderTotal, initData?.currency ?? "USD")}). Please confirm its status.`,
          },
        ],
      });
      setSharedNotice(`Shared ${createdOrder.orderId} in chat.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send message to host.");
    }
  };

  const resetForAnother = () => {
    setCreatedOrder(null);
    setError(null);
    setSharedNotice(null);
    const firstSku = initData?.products[0]?.productId ?? "";
    setLines([{ id: nextLineId, productId: firstSku, quantity: 1 }]);
    setNextLineId((n) => n + 1);
  };

  const currency = initData?.currency ?? "USD";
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
            New Sales Order{initData?.organizationName ? ` — ${initData.organizationName}` : ""}
          </h1>
          <p className="sr-subtitle">
            {initData
              ? "Prices are locked from your company's product catalog on submit."
              : isConnected
                ? "Loading company customers and product catalog..."
                : "Connecting to host..."}
          </p>
        </div>
        <span className="sr-badge">Company-scoped</span>
      </header>

      {error && (
        <div className="sr-alert sr-alert-error" role="alert">
          {error}
        </div>
      )}

      {sharedNotice && (
        <div className="sr-alert sr-alert-success" role="status">
          {sharedNotice}
        </div>
      )}

      {createdOrder ? (
        <section className="sr-card" aria-label="Order created confirmation">
          <div className="sr-alert sr-alert-success" role="status">
            Created order <strong className="sr-mono">{createdOrder.orderId}</strong> for{" "}
            <strong>{createdOrder.customerName}</strong> ({createdOrder.status},{" "}
            {createdOrder.orderDate}) — total{" "}
            <strong>{formatMoney(createdOrder.orderTotal, currency)}</strong>.
          </div>

          <div className="sr-table-wrap" style={{ marginBottom: 12 }}>
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">SKU</th>
                  <th scope="col">Product</th>
                  <th scope="col" className="sr-num">Qty</th>
                  <th scope="col" className="sr-num">Unit Price</th>
                  <th scope="col" className="sr-num">Line Total</th>
                </tr>
              </thead>
              <tbody>
                {createdOrder.items.map((item) => (
                  <tr key={item.lineNumber}>
                    <td className="sr-mono">{item.productId}</td>
                    <td>{item.productName}</td>
                    <td className="sr-num">{item.quantity}</td>
                    <td className="sr-num">{formatMoney(item.unitPrice, currency)}</td>
                    <td className="sr-num">{formatMoney(item.lineTotal, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="sr-btn sr-btn-primary" onClick={() => void shareInChat()}>
              Post confirmation to chat
            </button>
            <button type="button" className="sr-btn" onClick={resetForAnother}>
              Create another order
            </button>
          </div>
        </section>
      ) : !initData ? (
        <div className="sr-card sr-empty">Loading order form...</div>
      ) : initData.customers.length === 0 || initData.products.length === 0 ? (
        <div className="sr-card sr-empty">
          Your company needs at least one customer and one product before creating an order.
        </div>
      ) : (
        <form className="sr-card" onSubmit={(e) => void handleSubmit(e)}>
          <div className="sr-grid-2" style={{ marginBottom: 12 }}>
            <label className="sr-field">
              <span className="sr-label">Customer</span>
              <select
                className="sr-select"
                value={customerId}
                required
                disabled={submitting}
                onChange={(e) => setCustomerId(e.target.value)}
              >
                {initData.customers.map((c) => (
                  <option key={c.customerId} value={c.customerId}>
                    {c.name} ({c.customerId} · {c.city})
                  </option>
                ))}
              </select>
            </label>

            <label className="sr-field">
              <span className="sr-label">Order Date</span>
              <input
                type="date"
                className="sr-input"
                value={orderDate}
                required
                disabled={submitting}
                onChange={(e) => setOrderDate(e.target.value)}
              />
            </label>

            <label className="sr-field">
              <span className="sr-label">Initial Status</span>
              <select
                className="sr-select"
                value={status}
                disabled={submitting}
                onChange={(e) =>
                  setStatus(e.target.value as "pending" | "completed" | "shipped")
                }
              >
                <option value="pending">pending</option>
                <option value="completed">completed</option>
                <option value="shipped">shipped</option>
              </select>
            </label>
          </div>

          <div style={{ marginBottom: 12 }}>
            <div className="sr-header" style={{ marginBottom: 6 }}>
              <span className="sr-label">Line Items ({lines.length}/25)</span>
              <button
                type="button"
                className="sr-btn sr-btn-sm"
                disabled={submitting || lines.length >= 25}
                onClick={addLine}
              >
                + Add line
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {lines.map((line, idx) => {
                const product = productMap.get(line.productId);
                const lineEst = product ? product.catalogPrice * (line.quantity || 0) : 0;
                return (
                  <div key={line.id} className="sr-line-row">
                    <select
                      aria-label={`Product for line ${idx + 1}`}
                      className="sr-select"
                      value={line.productId}
                      disabled={submitting}
                      onChange={(e) => updateLine(line.id, { productId: e.target.value })}
                    >
                      {initData.products.map((p) => (
                        <option key={p.productId} value={p.productId}>
                          {p.name} ({p.productId} — {formatMoney(p.catalogPrice, currency)})
                        </option>
                      ))}
                    </select>
                    <input
                      aria-label={`Quantity for line ${idx + 1}`}
                      type="number"
                      min={1}
                      max={10000}
                      step={1}
                      className="sr-input sr-num"
                      value={line.quantity}
                      disabled={submitting}
                      onChange={(e) =>
                        updateLine(line.id, {
                          quantity: Math.max(1, Number.parseInt(e.target.value || "1", 10) || 1),
                        })
                      }
                    />
                    <span className="sr-num" style={{ minWidth: 74, fontWeight: 600 }}>
                      {formatMoney(lineEst, currency)}
                    </span>
                    <button
                      type="button"
                      className="sr-btn sr-btn-sm"
                      aria-label={`Remove line ${idx + 1}`}
                      disabled={submitting || lines.length <= 1}
                      onClick={() => removeLine(line.id)}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div
            className="sr-footer"
            style={{ borderTop: "1px solid var(--sr-border)", paddingTop: 10 }}
          >
            <div>
              Estimated total: <strong>{formatMoney(estimatedTotal, currency)}</strong>
            </div>
            <button
              type="submit"
              className="sr-btn sr-btn-primary"
              disabled={!isConnected || submitting}
            >
              {submitting ? "Creating order..." : "Create Order"}
            </button>
          </div>
        </form>
      )}
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrderFormApp />);
}

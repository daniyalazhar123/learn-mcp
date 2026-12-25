export interface ToolResultLike {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export type OrderStatus = "completed" | "shipped" | "pending" | "cancelled";

export interface OrderSummary {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
}

export interface ListOrdersPayload {
  organizationName: string;
  orders: OrderSummary[];
  pageCount: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface OrderLineItem {
  lineNumber: number;
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderDetail {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
  items: OrderLineItem[];
}

export interface OrderDetailPayload {
  organizationName: string;
  order: OrderDetail;
}

export type SalesGroupBy = "month" | "product" | "customer";

export interface SalesBucket {
  key: string;
  label: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface SalesSummaryPayload {
  organizationName: string;
  groupBy: SalesGroupBy;
  grandTotalRevenue: number;
  totalOrders: number;
  buckets: SalesBucket[];
}

export interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

export interface ProductOption {
  productId: string;
  name: string;
  catalogPrice: number;
}

export interface OrderFormInitPayload {
  organizationName: string;
  currency: string;
  defaultCustomerId: string | null;
  defaultStatus: "pending" | "completed" | "shipped";
  customers: CustomerOption[];
  products: ProductOption[];
}

export interface CreateOrderPayload {
  organizationName: string;
  order: OrderDetail;
}

function getTextBlocks(result: ToolResultLike): string[] {
  if (!Array.isArray(result.content)) return [];
  const texts: string[] = [];
  for (const item of result.content) {
    if (item && typeof item === "object" && item.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    }
  }
  return texts;
}

export function extractToolError(result: ToolResultLike | null | undefined): string | null {
  if (!result || !result.isError) return null;
  const text = getTextBlocks(result).join("\n").trim();
  return text || "The server returned an error.";
}

// Reads structuredContent first (standard MCP Apps / MCP v2 outputSchema path),
// with a safe fallback to parsing JSON text content if a host omits structuredContent.
export function extractToolPayload<T>(result: ToolResultLike | null | undefined): {
  data: T | null;
  error: string | null;
} {
  if (!result) {
    return { data: null, error: null };
  }
  if (result.isError) {
    return { data: null, error: extractToolError(result) };
  }
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { data: result.structuredContent as T, error: null };
  }
  for (const text of getTextBlocks(result)) {
    const trimmed = text.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    try {
      return { data: JSON.parse(trimmed) as T, error: null };
    } catch {
      // Ignore non-JSON text summaries; continue checking remaining blocks.
    }
  }
  return {
    data: null,
    error: "Tool result did not include structured data for this widget.",
  };
}

export function formatMoney(amount: number, currency = "USD"): string {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(safeAmount);
  } catch {
    return `${currency} ${safeAmount.toFixed(2)}`;
  }
}

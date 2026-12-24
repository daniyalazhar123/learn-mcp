import { tracing } from "cloudflare:workers";

export interface ToolCallIdentity {
  requestId: string;
  orgId: string;
  userId: string;
}

export interface ToolCallLogEntry {
  timestamp: string;
  request_id: string;
  tool_name: string;
  org_id: string;
  user_id: string;
  duration_ms: number;
  success: boolean;
  error_type: string | null;
}

function toolErrorText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part && typeof part === "object" && "text" in part) {
        const text = (part as { text?: unknown }).text;
        return typeof text === "string" ? text : "";
      }
      return "";
    })
    .join(" ");
}

export function classifyToolResult(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  if ((result as { isError?: unknown }).isError !== true) return null;
  const text = toolErrorText(result).toLowerCase();
  if (text.includes("403 forbidden") || text.includes("forbidden")) return "forbidden";
  if (text.includes("429") || text.includes("rate limit")) return "rate_limit";
  if (text.includes("confirmation required")) return "confirmation_required";
  if (text.includes("not found")) return "not_found";
  if (
    text.includes("invalid") ||
    text.includes("validation") ||
    text.includes("required") ||
    text.includes("must be")
  ) {
    return "validation";
  }
  return "tool_error";
}

export function buildToolCallLog(
  identity: ToolCallIdentity,
  toolName: string,
  startedAt: number,
  result?: unknown,
  error?: unknown,
): ToolCallLogEntry {
  const isErrorResult =
    result !== null &&
    typeof result === "object" &&
    (result as { isError?: unknown }).isError === true;
  const success = error === undefined && !isErrorResult;
  const errorType =
    error !== undefined
      ? error instanceof Error
        ? error.name || "error"
        : "error"
      : classifyToolResult(result);
  return {
    timestamp: new Date().toISOString(),
    request_id: identity.requestId,
    tool_name: toolName,
    org_id: identity.orgId,
    user_id: identity.userId,
    duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
    success,
    error_type: errorType,
  };
}

export function logToolCall(entry: ToolCallLogEntry): void {
  console.log(JSON.stringify({ event: "tool_call", ...entry }));
}

export async function withSpan<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return await tracing.startActiveSpan(name, async () => await fn());
}

export function traceWorkflowStep<T extends object>(step: T): T {
  return new Proxy(step, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop !== "do") {
        return (value as (...args: unknown[]) => unknown).bind(target);
      }
      return (...args: unknown[]) => {
        const stepName = typeof args[0] === "string" ? args[0] : "unknown";
        return withSpan(`workflow.step.${stepName}`, () =>
          Promise.resolve((value as (...a: unknown[]) => unknown).apply(target, args)),
        );
      };
    },
  });
}

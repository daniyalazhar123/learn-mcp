import type { ServerContext } from "@modelcontextprotocol/server";
import {
  EventsError,
  EventsExtension,
  type CheckContext,
  type EventContext,
  type EventResult,
  type WebhookSendOutcome,
  type WebhookSendRequest,
  type WebhookSubscriptionRecord,
  type WebhookSubscriptionStore,
} from "@modelcontextprotocol/server/ext/events";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type {
  ReadDeliveredEventsResult,
  UserState,
} from "./user-state";

interface EventStateStub {
  subscribeToEvent(eventName: string, mode: string, subscriptionId: string): Promise<void>;
  unsubscribeFromEvent(eventName: string, subscriptionId: string): Promise<void>;
  readDeliveredEvents(
    eventName: string,
    cursor: string | null,
    maxEvents: number,
    maxAgeMs?: number,
  ): Promise<ReadDeliveredEventsResult>;
  putWebhookSubscription(id: string, recordJson: string): Promise<void>;
  getWebhookSubscription(id: string): Promise<string | null>;
  deleteWebhookSubscription(id: string): Promise<boolean>;
}

// ============================================================================
// Step 15: MCP Events extension definitions, delivery guards, and principal
// helpers. This module has no runtime import from server.ts so the per-request
// McpServer factory and the module-level EventsExtension can share it safely.
// ============================================================================

export const EVENT_QUEUE = "learn-mcp-step-18-events";
export const EVENT_DLQ = "learn-mcp-step-18-events-dlq";

// Mirrors server.ts's Step 7 tenantEnvelopeSchema so queue messages carry the
// same (orgId, userId, requestId) envelope on every event.
const eventTenantEnvelopeSchema = z
  .object({
    orgId: z.string().trim().min(1),
    userId: z.string().trim().min(1),
    requestId: z.string().trim().min(1),
  })
  .strict();

export const salesEventNameSchema = z.enum(["order.created", "sales.threshold_reached"]);
export type SalesEventName = z.infer<typeof salesEventNameSchema>;

// Small, actionable payloads: IDs, totals, and a customer display name only.
// Never include full personal data (no email, address, phone, or city).
export const orderCreatedPayloadSchema = z
  .object({
    orderId: z.string().trim().min(1).max(120),
    total: z.number().finite().nonnegative(),
    customerName: z.string().trim().min(1).max(200),
    currency: z.string().regex(/^[A-Z]{3}$/),
    orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .strict();

export type OrderCreatedPayload = z.infer<typeof orderCreatedPayloadSchema>;

export const salesThresholdReachedPayloadSchema = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/),
    total: z.number().finite().nonnegative(),
    threshold: z.number().finite().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict();

export type SalesThresholdReachedPayload = z.infer<typeof salesThresholdReachedPayloadSchema>;

export type SalesEventPayload = OrderCreatedPayload | SalesThresholdReachedPayload;

export const eventQueueMessageSchema = z.discriminatedUnion("eventName", [
  eventTenantEnvelopeSchema
    .extend({
      eventId: z.string().trim().min(1).max(120),
      eventName: z.literal("order.created"),
      occurredAt: z.string().trim().min(1).max(64),
      payload: orderCreatedPayloadSchema,
    })
    .strict(),
  eventTenantEnvelopeSchema
    .extend({
      eventId: z.string().trim().min(1).max(120),
      eventName: z.literal("sales.threshold_reached"),
      occurredAt: z.string().trim().min(1).max(64),
      payload: salesThresholdReachedPayloadSchema,
    })
    .strict(),
]);

export type EventQueueMessage = z.infer<typeof eventQueueMessageSchema>;

export interface EventDeliveryRecord {
  eventId: string;
  eventName: SalesEventName;
  payload: Record<string, unknown>;
  occurredAt: string;
}

// The full principal is stored in EventContext.principal and used for the
// per-user UserState Durable Object name: org:<orgId>:user:<userId>.
export function eventPrincipal(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}`;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function parseEventPrincipal(
  principal: string | null | undefined,
): { orgId: string; userId: string } | null {
  if (!principal || !principal.startsWith("org:")) return null;
  const marker = ":user:";
  const index = principal.lastIndexOf(marker);
  if (index <= 4) return null;
  const orgId = principal.slice(4, index);
  const userId = principal.slice(index + marker.length);
  if (!orgId || !userId) return null;
  if (!SAFE_SEGMENT_RE.test(orgId) || !SAFE_SEGMENT_RE.test(userId)) return null;
  if (orgId.includes("..") || userId.includes("..")) return null;
  return { orgId, userId };
}

interface EventWorkerEnv {
  USER_STATE?: DurableObjectNamespace<UserState>;
  SETTINGS_KV?: KVNamespace;
}

function getEventWorkerEnv(): EventWorkerEnv {
  return env as unknown as EventWorkerEnv;
}

function stateStubFor(orgId: string, userId: string): EventStateStub {
  const binding = getEventWorkerEnv().USER_STATE;
  if (!binding) {
    throw new EventsError("unsupported", "USER_STATE Durable Object binding is not configured.");
  }
  const id = binding.idFromName(eventPrincipal(orgId, userId));
  return binding.get(id) as unknown as EventStateStub;
}

function requirePrincipal(principal: string | null): { orgId: string; userId: string } {
  const parsed = parseEventPrincipal(principal);
  if (!parsed) {
    throw new EventsError("forbidden", "Events require an authenticated company member.");
  }
  return parsed;
}

function tenantFromServerContext(
  ctx: ServerContext,
): { orgId: string; userId: string } | null {
  const extra = ctx.http?.authInfo?.extra as Record<string, unknown> | undefined;
  const tenant = extra?.tenantContext as Record<string, unknown> | undefined;
  if (
    !tenant ||
    typeof tenant.orgId !== "string" ||
    typeof tenant.userId !== "string" ||
    !tenant.orgId ||
    !tenant.userId
  ) {
    return null;
  }
  return { orgId: tenant.orgId, userId: tenant.userId };
}

// ============================================================================
// Webhook URL safety and sender
// ============================================================================
// The sender refuses non-HTTPS URLs, credentials in the URL, and local or
// private hosts itself (never relying only on the platform), and never follows
// redirects. Tests cover the URL guard directly.

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  if (!parts.every((part) => /^\d{1,3}$/.test(part))) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => octet < 0 || octet > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isLocalOrPrivateHostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) return true;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname.endsWith(".local") || hostname.endsWith(".internal")) return true;
  if (hostname.includes("%")) return true;
  if (isPrivateIpv4(hostname)) return true;
  if (hostname.includes(":")) {
    if (hostname === "::" || hostname === "::1") return true;
    if (hostname.startsWith("::ffff:")) return true;
    if (/^fe[89ab]/.test(hostname)) return true;
    if (/^f[cd]/.test(hostname)) return true;
    if (/^ff/.test(hostname)) return true;
  }
  return false;
}

export function validateWebhookUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Webhook URL is not a valid URL." };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "Webhook URL must use https." };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Webhook URL must not contain credentials." };
  }
  if (isLocalOrPrivateHostname(url.hostname)) {
    return { ok: false, reason: "Webhook URL must not point to a local or private address." };
  }
  return { ok: true, url };
}

async function sendEventWebhook(request: WebhookSendRequest): Promise<WebhookSendOutcome> {
  const checked = validateWebhookUrl(request.url);
  if (!checked.ok) return { error: "connection_refused" };
  try {
    const response = await fetch(checked.url.toString(), {
      method: "POST",
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      signal: request.signal,
    });
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      return { status: response.status, body: "" };
    }
    const body = await response.text().catch(() => "");
    return { status: response.status, body: body.slice(0, 4096) };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { error: "timeout" };
    }
    return { error: "connection_refused" };
  }
}

// ============================================================================
// UserState Durable Object backed webhook subscription store
// ============================================================================
// Each user's webhook subscription records (including their signing secret)
// live inside their own UserState Durable Object. A small company-scoped KV key
// indexes the record id to its owner so store.get(id) can find the right DO.

class UserStateWebhookSubscriptionStore implements WebhookSubscriptionStore {
  private getKv(): KVNamespace {
    const kv = getEventWorkerEnv().SETTINGS_KV;
    if (!kv) throw new Error("SETTINGS_KV binding is not configured.");
    return kv;
  }

  private static indexKey(orgId: string, id: string): string {
    return `org:${orgId}:webhooksub:${id}`;
  }

  private async findIndex(
    id: string,
  ): Promise<{ key: string; orgId: string; userId: string } | null> {
    const kv = this.getKv();
    const marker = ":webhooksub:";
    let cursor: string | undefined;
    do {
      const list = await kv.list({ prefix: "org:", cursor });
      for (const key of list.keys) {
        const index = key.name.indexOf(marker);
        if (index <= 4) continue;
        if (key.name.slice(index + marker.length) !== id) continue;
        const orgId = key.name.slice(4, index);
        const userId = await kv.get(key.name);
        if (orgId && userId) return { key: key.name, orgId, userId };
      }
      cursor = list.list_complete ? undefined : list.cursor;
    } while (cursor);
    return null;
  }

  async get(id: string): Promise<WebhookSubscriptionRecord | undefined> {
    const found = await this.findIndex(id);
    if (!found) return undefined;
    const raw = await stateStubFor(found.orgId, found.userId).getWebhookSubscription(id);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as WebhookSubscriptionRecord;
    } catch {
      return undefined;
    }
  }

  async put(record: WebhookSubscriptionRecord): Promise<void> {
    const parsed = parseEventPrincipal(record.principal);
    if (!parsed) throw new Error("Webhook subscription principal is invalid.");
    await stateStubFor(parsed.orgId, parsed.userId).putWebhookSubscription(
      record.id,
      JSON.stringify(record),
    );
    await this.getKv().put(
      UserStateWebhookSubscriptionStore.indexKey(parsed.orgId, record.id),
      parsed.userId,
    );
  }

  async delete(id: string): Promise<boolean> {
    const found = await this.findIndex(id);
    if (!found) return false;
    const deleted = await stateStubFor(found.orgId, found.userId).deleteWebhookSubscription(id);
    await this.getKv().delete(found.key);
    return deleted;
  }

  async *listByName(name: string): AsyncIterable<WebhookSubscriptionRecord> {
    const kv = this.getKv();
    const marker = ":webhooksub:";
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const list = await kv.list({ prefix: "org:", cursor });
      for (const key of list.keys) {
        const index = key.name.indexOf(marker);
        if (index <= 4) continue;
        const id = key.name.slice(index + marker.length);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const record = await this.get(id);
        if (record && record.name === name) yield record;
      }
      cursor = list.list_complete ? undefined : list.cursor;
    } while (cursor);
  }
}

// ============================================================================
// Registered Events extension (one module-level instance, shared by every
// per-request McpServer). Event delivery goes through the queue into each
// subscribed user's UserState Durable Object; check() reads from that object.
// ============================================================================

export const EVENTS_EXTENSION = new EventsExtension({
  getPrincipal: (serverCtx) => {
    const tenant = tenantFromServerContext(serverCtx);
    return tenant ? eventPrincipal(tenant.orgId, tenant.userId) : null;
  },
  webhookTtlMs: 24 * 60 * 60 * 1000,
  webhookSender: sendEventWebhook,
  webhookStore: new UserStateWebhookSubscriptionStore(),
  defaultNextPollMs: 2_000,
  onerror: (error) => {
    console.warn(
      JSON.stringify({
        event: "mcp_events_error",
        message: error.message,
      }),
    );
  },
});

async function subscribeUser(
  ctx: EventContext,
  _args: Record<string, never>,
): Promise<void> {
  const tenant = requirePrincipal(ctx.principal);
  await stateStubFor(tenant.orgId, tenant.userId).subscribeToEvent(
    ctx.name,
    ctx.mode,
    ctx.subscriptionId,
  );
}

async function unsubscribeUser(
  ctx: EventContext,
  _args: Record<string, never>,
): Promise<void> {
  const tenant = requirePrincipal(ctx.principal);
  await stateStubFor(tenant.orgId, tenant.userId).unsubscribeFromEvent(
    ctx.name,
    ctx.subscriptionId,
  );
}

async function checkUserEvents<T extends Record<string, unknown>>(
  ctx: CheckContext,
  cursor: string | null,
): Promise<EventResult<T>> {
  const tenant = requirePrincipal(ctx.principal);
  const result = await stateStubFor(tenant.orgId, tenant.userId).readDeliveredEvents(
    ctx.name,
    cursor,
    ctx.maxEvents ?? 100,
    ctx.maxAgeMs,
  );
  return {
    events: result.events.map((event) => ({
      eventId: event.eventId,
      timestamp: event.timestamp,
      data: event.data as T,
    })),
    cursor: result.cursor,
    truncated: result.truncated,
    hasMore: result.hasMore,
    nextPollMs: 2_000,
  };
}

const subscriptionInputSchema = z.object({}).strict();

EVENTS_EXTENSION.registerEvent("order.created", {
  description:
    "A new sales order was created. Payload: orderId, total, customerName, currency, orderDate (never full personal data).",
  inputSchema: subscriptionInputSchema,
  payloadSchema: orderCreatedPayloadSchema,
  onSubscribe: subscribeUser,
  onUnsubscribe: unsubscribeUser,
  check: (ctx, _args, cursor) => checkUserEvents<OrderCreatedPayload>(ctx, cursor),
});

EVENTS_EXTENSION.registerEvent("sales.threshold_reached", {
  description:
    "The company's monthly sales crossed its configurable salesThreshold. Payload: month (YYYY-MM), total, threshold, currency. Sent at most once per user, month, and threshold.",
  inputSchema: subscriptionInputSchema,
  payloadSchema: salesThresholdReachedPayloadSchema,
  onSubscribe: subscribeUser,
  onUnsubscribe: unsubscribeUser,
  check: (ctx, _args, cursor) =>
    checkUserEvents<SalesThresholdReachedPayload>(ctx, cursor),
});

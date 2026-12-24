import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

// ============================================================================
// Step 11: Strongly Consistent Per-User State with Cloudflare Durable Objects
// ============================================================================
// One SQLite-backed UserState Durable Object instance per (orgId, userId),
// addressed exclusively by tenantObjectName(ctx, "user") -> org:<orgId>:user:<userId>.
// Never addressed from tool input. Holds:
//   1. An in-progress draft order built across multiple tool calls
//   2. An exact per-user sliding-window rate limit (20 write calls / minute)
//   3. A 24-hour alarm that clears stale untouched drafts automatically

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000; // 60 seconds
export const MAX_DRAFT_ITEMS = 25;
export const MAX_ITEM_QUANTITY = 10_000;

export const draftOrderStatusSchema = z.enum(["pending", "completed", "shipped"]);
export type DraftOrderStatus = z.infer<typeof draftOrderStatusSchema>;

export const draftOrderItemSchema = z
  .object({
    productId: z.string().trim().min(1).max(64),
    quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
  })
  .strict();

export type DraftOrderItem = z.infer<typeof draftOrderItemSchema>;

export const draftOrderSchema = z.object({
  customerId: z.string().nullable(),
  orderDate: z.string().nullable(),
  status: draftOrderStatusSchema,
  items: z.array(draftOrderItemSchema),
  lineCount: z.number().int().min(0),
  totalUnits: z.number().int().min(0),
  updatedAt: z.string(),
  expiresAt: z.string(),
});

export type DraftOrder = z.infer<typeof draftOrderSchema>;

export interface AddToDraftPatch {
  customerId?: string;
  orderDate?: string;
  status?: DraftOrderStatus;
  items?: DraftOrderItem[];
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  windowSeconds: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface ClearDraftResult {
  cleared: boolean;
  previousLineCount: number;
}

export interface DeliveredEventRecord {
  eventId: string;
  eventName: string;
  data: Record<string, unknown>;
  timestamp: string;
}

export interface DeliverEventInput {
  eventId: string;
  eventName: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface DeliverEventResult {
  delivered: boolean;
  duplicate?: boolean;
  reason?: string;
}

export interface ReadDeliveredEventsResult {
  events: DeliveredEventRecord[];
  cursor: string | null;
  truncated: boolean;
  hasMore: boolean;
}

export interface EventSubscriptionSummary {
  eventName: string;
  mode: string;
  subscriptionId: string;
  subscribedAt: string;
  updatedAt: string;
}

interface StoredDraftPayload {
  customerId: string | null;
  orderDate: string | null;
  status: DraftOrderStatus;
  items: DraftOrderItem[];
}

interface DraftRow {
  payload: string;
  updated_at: number;
  expires_at: number;
}

function toDraftOrder(payload: StoredDraftPayload, updatedAtMs: number, expiresAtMs: number): DraftOrder {
  const totalUnits = payload.items.reduce((sum, item) => sum + item.quantity, 0);
  return {
    customerId: payload.customerId,
    orderDate: payload.orderDate,
    status: payload.status,
    items: payload.items,
    lineCount: payload.items.length,
    totalUnits,
    updatedAt: new Date(updatedAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export class UserState extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    // Initialize embedded SQLite tables synchronously so every RPC runs
    // atomically without awaiting between read and write.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_order (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS write_rate_limit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        tool_name TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_write_rate_limit_ts ON write_rate_limit(ts);
      CREATE TABLE IF NOT EXISTS event_subscriptions (
        event_name TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        subscribed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (event_name, subscription_id)
      );
      CREATE TABLE IF NOT EXISTS delivered_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        event_name TEXT NOT NULL,
        payload TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        delivered_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delivered_events_name_seq
        ON delivered_events(event_name, seq);
      CREATE TABLE IF NOT EXISTS event_threshold_state (
        month TEXT PRIMARY KEY,
        threshold REAL NOT NULL,
        total REAL NOT NULL,
        event_id TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_subscriptions (
        id TEXT PRIMARY KEY,
        record TEXT NOT NULL
      );
    `);
  }

  private readActiveDraftRow(nowMs: number): DraftRow | null {
    const rows = this.sql
      .exec("SELECT payload, updated_at, expires_at FROM draft_order WHERE id = 1")
      .toArray();
    if (rows.length === 0) return null;

    const row: DraftRow = {
      payload: String(rows[0].payload),
      updated_at: Number(rows[0].updated_at),
      expires_at: Number(rows[0].expires_at),
    };

    // Fail-safe expiry check in case a read arrives in the brief window before
    // the scheduled alarm fires.
    if (row.expires_at <= nowMs) {
      this.sql.exec("DELETE FROM draft_order WHERE id = 1");
      return null;
    }

    return row;
  }

  // Exact per-user sliding-window rate limit (20 write-tool calls per 60 seconds).
  // Runs synchronously on SQLite inside this single-threaded Durable Object so
  // simultaneous parallel calls can never race past the limit.
  async consumeWriteRateLimit(toolName: string): Promise<RateLimitResult> {
    const now = Date.now();
    const cutoff = now - WRITE_RATE_LIMIT_WINDOW_MS;

    this.sql.exec("DELETE FROM write_rate_limit WHERE ts <= ?", cutoff);

    const stats = this.sql
      .exec("SELECT COUNT(*) AS cnt, MIN(ts) AS oldest_ts FROM write_rate_limit")
      .one();

    const currentCount = Number(stats.cnt ?? 0);
    if (currentCount >= WRITE_RATE_LIMIT_MAX) {
      const oldestTs = Number(stats.oldest_ts ?? now);
      const resetAtMs = oldestTs + WRITE_RATE_LIMIT_WINDOW_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT_MAX,
        windowSeconds: Math.round(WRITE_RATE_LIMIT_WINDOW_MS / 1000),
        remaining: 0,
        retryAfterSeconds,
        resetAt: new Date(resetAtMs).toISOString(),
      };
    }

    this.sql.exec(
      "INSERT INTO write_rate_limit (ts, tool_name) VALUES (?, ?)",
      now,
      toolName,
    );

    const oldestAfterInsert =
      currentCount === 0 ? now : Number(stats.oldest_ts ?? now);

    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      windowSeconds: Math.round(WRITE_RATE_LIMIT_WINDOW_MS / 1000),
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - (currentCount + 1)),
      retryAfterSeconds: 0,
      resetAt: new Date(oldestAfterInsert + WRITE_RATE_LIMIT_WINDOW_MS).toISOString(),
    };
  }

  async addToDraft(patch: AddToDraftPatch): Promise<DraftOrder> {
    const now = Date.now();
    const existingRow = this.readActiveDraftRow(now);
    const current: StoredDraftPayload = existingRow
      ? (JSON.parse(existingRow.payload) as StoredDraftPayload)
      : {
          customerId: null,
          orderDate: null,
          status: "pending",
          items: [],
        };

    const nextCustomerId = patch.customerId !== undefined ? patch.customerId : current.customerId;
    const nextOrderDate = patch.orderDate !== undefined ? patch.orderDate : current.orderDate;
    const nextStatus = patch.status !== undefined ? patch.status : current.status;

    const mergedItems: DraftOrderItem[] = current.items.map((item) => ({ ...item }));
    if (patch.items && patch.items.length > 0) {
      for (const incoming of patch.items) {
        const existing = mergedItems.find((item) => item.productId === incoming.productId);
        if (existing) {
          const updatedQty = existing.quantity + incoming.quantity;
          if (updatedQty > MAX_ITEM_QUANTITY) {
            throw new Error(
              `Quantity for product "${incoming.productId}" would exceed the maximum of ${MAX_ITEM_QUANTITY} units per line item.`,
            );
          }
          existing.quantity = updatedQty;
        } else {
          if (mergedItems.length >= MAX_DRAFT_ITEMS) {
            throw new Error(
              `Draft order cannot hold more than ${MAX_DRAFT_ITEMS} distinct line items.`,
            );
          }
          mergedItems.push({ productId: incoming.productId, quantity: incoming.quantity });
        }
      }
    }

    const updatedPayload: StoredDraftPayload = {
      customerId: nextCustomerId,
      orderDate: nextOrderDate,
      status: nextStatus,
      items: mergedItems,
    };

    const expiresAtMs = now + DRAFT_TTL_MS;
    this.sql.exec(
      `INSERT INTO draft_order (id, payload, updated_at, expires_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         payload = excluded.payload,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at`,
      JSON.stringify(updatedPayload),
      now,
      expiresAtMs,
    );

    // Schedule (or reset) the 24-hour cleanup alarm so untouched drafts expire cleanly.
    await this.ctx.storage.setAlarm(expiresAtMs);

    return toDraftOrder(updatedPayload, now, expiresAtMs);
  }

  async viewDraft(): Promise<DraftOrder | null> {
    const now = Date.now();
    const row = this.readActiveDraftRow(now);
    if (!row) {
      await this.ctx.storage.deleteAlarm();
      return null;
    }
    const payload = JSON.parse(row.payload) as StoredDraftPayload;
    return toDraftOrder(payload, row.updated_at, row.expires_at);
  }

  async clearDraft(): Promise<ClearDraftResult> {
    const now = Date.now();
    const row = this.readActiveDraftRow(now);
    let previousLineCount = 0;
    if (row) {
      const payload = JSON.parse(row.payload) as StoredDraftPayload;
      previousLineCount = payload.items.length;
    }

    this.sql.exec("DELETE FROM draft_order WHERE id = 1");
    await this.ctx.storage.deleteAlarm();

    return {
      cleared: row !== null,
      previousLineCount,
    };
  }

  // ==========================================================================
  // Step 15: Event subscriptions, deduplicated delivery, and threshold state
  // ==========================================================================
  // Everything here lives in the user's own UserState Durable Object, named
  // from the verified company and user IDs, never from tool input. A company
  // event is fanned out by finding each current company member's object.

  async subscribeToEvent(
    eventName: string,
    mode: string,
    subscriptionId: string,
  ): Promise<void> {
    const key = eventName.trim();
    const subId = subscriptionId.trim();
    if (!key || !subId) throw new Error("Event subscription requires an event name and id.");
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO event_subscriptions
         (event_name, subscription_id, mode, subscribed_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_name, subscription_id) DO UPDATE SET
         mode = excluded.mode,
         updated_at = excluded.updated_at`,
      key,
      subId,
      mode,
      now,
      now,
    );
  }

  async unsubscribeFromEvent(eventName: string, subscriptionId: string): Promise<void> {
    this.sql.exec(
      "DELETE FROM event_subscriptions WHERE event_name = ? AND subscription_id = ?",
      eventName.trim(),
      subscriptionId.trim(),
    );
  }

  async listEventSubscriptions(): Promise<EventSubscriptionSummary[]> {
    return this.sql
      .exec(
        `SELECT event_name, subscription_id, mode, subscribed_at, updated_at
           FROM event_subscriptions
          ORDER BY event_name ASC, subscribed_at ASC`,
      )
      .toArray()
      .map((row) => ({
        eventName: String(row.event_name),
        subscriptionId: String(row.subscription_id),
        mode: String(row.mode),
        subscribedAt: new Date(Number(row.subscribed_at)).toISOString(),
        updatedAt: new Date(Number(row.updated_at)).toISOString(),
      }));
  }

  async clearEventSubscriptions(): Promise<void> {
    this.sql.exec("DELETE FROM event_subscriptions");
  }

  async deliverEvent(input: DeliverEventInput): Promise<DeliverEventResult> {
    const eventId = input.eventId.trim();
    const eventName = input.eventName.trim();
    if (!eventId || !eventName) {
      return { delivered: false, reason: "invalid_event" };
    }

    const subscription = this.sql
      .exec(
        "SELECT 1 AS ok FROM event_subscriptions WHERE event_name = ? OR event_name = '*' LIMIT 1",
        eventName,
      )
      .toArray();
    if (subscription.length === 0) {
      return { delivered: false, reason: "not_subscribed" };
    }

    const duplicate = this.sql
      .exec("SELECT 1 AS ok FROM delivered_events WHERE event_id = ? LIMIT 1", eventId)
      .toArray();
    if (duplicate.length > 0) {
      return { delivered: false, duplicate: true, reason: "duplicate_event_id" };
    }

    const now = Date.now();
    if (eventName === "sales.threshold_reached") {
      const month = typeof input.payload.month === "string" ? input.payload.month : "";
      const threshold = Number(input.payload.threshold);
      const total = Number(input.payload.total);
      if (month && Number.isFinite(threshold)) {
        const existing = this.sql
          .exec("SELECT threshold FROM event_threshold_state WHERE month = ? LIMIT 1", month)
          .toArray()[0];
        if (existing && Number(existing.threshold) >= threshold) {
          return { delivered: false, duplicate: true, reason: "threshold_already_sent" };
        }
        this.sql.exec(
          `INSERT INTO event_threshold_state (month, threshold, total, event_id, sent_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(month) DO UPDATE SET
             threshold = excluded.threshold,
             total = excluded.total,
             event_id = excluded.event_id,
             sent_at = excluded.sent_at`,
          month,
          threshold,
          Number.isFinite(total) ? total : 0,
          eventId,
          now,
        );
      }
    }

    this.sql.exec(
      `INSERT INTO delivered_events
         (event_id, event_name, payload, occurred_at, delivered_at)
       VALUES (?, ?, ?, ?, ?)`,
      eventId,
      eventName,
      JSON.stringify(input.payload),
      input.occurredAt,
      now,
    );

    return { delivered: true };
  }

  async readDeliveredEvents(
    eventName: string,
    cursor: string | null,
    maxEvents: number,
    maxAgeMs?: number,
  ): Promise<ReadDeliveredEventsResult> {
    const maxRow = this.sql
      .exec("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM delivered_events")
      .one();
    const headSeq = Number(maxRow.max_seq ?? 0);

    if (cursor === null || cursor === undefined) {
      return { events: [], cursor: `seq:${headSeq}`, truncated: false, hasMore: false };
    }

    const match = /^seq:(\d+)$/.exec(cursor);
    if (!match) {
      return { events: [], cursor: `seq:${headSeq}`, truncated: true, hasMore: false };
    }
    const afterSeq = Number(match[1]);
    if (!Number.isSafeInteger(afterSeq)) {
      return { events: [], cursor: `seq:${headSeq}`, truncated: true, hasMore: false };
    }

    const limit = Math.max(1, Math.min(Number.isSafeInteger(maxEvents) ? maxEvents : 100, 1_000));
    const rows = this.sql
      .exec(
        `SELECT seq, event_id, payload, occurred_at
           FROM delivered_events
          WHERE event_name = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?`,
        eventName,
        afterSeq,
        limit + 1,
      )
      .toArray();

    const floor = typeof maxAgeMs === "number" && Number.isFinite(maxAgeMs)
      ? Date.now() - Math.max(0, maxAgeMs)
      : null;
    const events: DeliveredEventRecord[] = [];
    let nextSeq = afterSeq;
    let truncated = false;
    let hasMore = false;

    for (const row of rows) {
      const seq = Number(row.seq);
      const occurredAt = String(row.occurred_at);
      if (floor !== null) {
        const parsedTime = Date.parse(occurredAt);
        if (Number.isFinite(parsedTime) && parsedTime < floor) {
          truncated = true;
          nextSeq = seq;
          continue;
        }
      }
      if (events.length >= limit) {
        hasMore = true;
        break;
      }
      let data: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(row.payload)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        data = {};
      }
      events.push({
        eventId: String(row.event_id),
        eventName,
        data,
        timestamp: occurredAt,
      });
      nextSeq = seq;
    }

    return {
      events,
      cursor: `seq:${nextSeq}`,
      truncated,
      hasMore,
    };
  }

  // Step 15 webhook-subscription persistence (the signing secret stays inside
  // this user's Durable Object; the Events extension reads it through the store).
  async putWebhookSubscription(id: string, recordJson: string): Promise<void> {
    this.sql.exec(
      `INSERT INTO webhook_subscriptions (id, record) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET record = excluded.record`,
      id,
      recordJson,
    );
  }

  async getWebhookSubscription(id: string): Promise<string | null> {
    const row = this.sql
      .exec("SELECT record FROM webhook_subscriptions WHERE id = ? LIMIT 1", id)
      .toArray()[0];
    return row ? String(row.record) : null;
  }

  async deleteWebhookSubscription(id: string): Promise<boolean> {
    const before = this.sql
      .exec("SELECT 1 AS ok FROM webhook_subscriptions WHERE id = ? LIMIT 1", id)
      .toArray();
    this.sql.exec("DELETE FROM webhook_subscriptions WHERE id = ?", id);
    return before.length > 0;
  }

  async listWebhookSubscriptionsByName(name: string): Promise<string[]> {
    const rows = this.sql
      .exec("SELECT record FROM webhook_subscriptions")
      .toArray();
    const matches: string[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.record)) as { name?: unknown };
        if (parsed.name === name) matches.push(String(row.record));
      } catch {
        // Ignore a corrupt record rather than breaking unrelated subscriptions.
      }
    }
    return matches;
  }

  // Triggered automatically by Cloudflare after 24 hours of draft inactivity.
  // When no requests arrive between edits and the alarm, Cloudflare evicts the
  // object from memory while keeping its SQLite storage and alarm persisted.
  override async alarm(): Promise<void> {
    const now = Date.now();
    const rows = this.sql
      .exec("SELECT expires_at FROM draft_order WHERE id = 1")
      .toArray();
    if (rows.length === 0) return;

    const expiresAtMs = Number(rows[0].expires_at);
    if (expiresAtMs <= now) {
      this.sql.exec("DELETE FROM draft_order WHERE id = 1");
    } else {
      // Draft was updated after the alarm was originally queued; reschedule for the new expiry.
      await this.ctx.storage.setAlarm(expiresAtMs);
    }
  }
}

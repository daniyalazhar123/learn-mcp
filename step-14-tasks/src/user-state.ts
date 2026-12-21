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

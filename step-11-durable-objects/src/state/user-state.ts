import { DurableObject } from "cloudflare:workers";
import { MAX_ORDER_LINES } from "../sales/create-order";

/**
 * One signed-in user's small, exact state in one company: the order they are
 * drafting, and when they last called a write tool (the rate limit).
 *
 * There is one object per name, org:<orgId>:user:<userId>, and every request
 * for that name reaches the same object, from any copy of the Worker. Reach it
 * only through userState() in ./index, which builds the name from the verified
 * token.
 *
 * Two rules keep it exact:
 *   - Everything is in this.ctx.storage, never in a class field. An idle object
 *     is dropped from memory, and fields go with it; storage stays.
 *   - Every method does its storage work in one go, with no `await`. Nothing
 *     can run in the middle, so two calls can't both read a stale value. Slow
 *     work (Neon) belongs in the tool, where it can't hold up the user's other calls.
 *
 * When no requests arrive, Cloudflare drops the object from memory after a few
 * seconds and it uses no compute. Its storage and its alarm stay. The alarm
 * wakes it, even if the user never comes back, to clear a draft they forgot.
 *
 * Only ids, quantities and dates are kept here. Names and prices are read from
 * Neon when they are shown, and the order itself is only ever saved there.
 */

/** An order's own limit, so a full draft can always be submitted. */
export const MAX_DRAFT_LINES = MAX_ORDER_LINES;

/** A draft nobody has changed for this long is cleared. */
export const DRAFT_TTL_HOURS = 24;
const DRAFT_TTL_MS = DRAFT_TTL_HOURS * 60 * 60 * 1000;

/** The rate limit: this many write-tool calls per user in any window this long. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_SECONDS = 60;

export type WriteCallResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export type DraftLine = { productId: number; quantity: number };

export type Draft = {
  /** Made once per draft and saved with the order, so submitting twice can't create two orders. */
  draftId: string;
  customerId: number | null;
  /** YYYY-MM-DD, or null for the day it is submitted. */
  orderedOn: string | null;
  lines: DraftLine[];
  /** Milliseconds since 1970: the last edit or submit. Reading a draft doesn't change it. */
  updatedAt: number;
  /** true while a submit is under way, or ended without a clear answer. */
  submitting: boolean;
};

/** What to change. Anything left out stays as it was. */
export type DraftChange = {
  customerId?: number;
  orderedOn?: string;
  /** Each sets that product's quantity; 0 takes it off the draft. */
  lines?: DraftLine[];
};

/**
 * Methods return what happened instead of throwing: an error thrown here
 * reaches the Worker as a plain Error, without its class or its fields.
 */
export type UpdateResult =
  | { status: "updated"; draft: Draft }
  | { status: "submitting" }
  | { status: "too_many_lines"; max: number };

type DraftRow = {
  draft_id: string;
  customer_id: number | null;
  ordered_on: string | null;
  updated_at: number;
  submitting: number; // SQLite has no boolean: 0 or 1
};

export class UserState extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Runs each time the object wakes, before any call is let in. `only_row`
    // can only be 1, so there is never a second draft.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (
        only_row    INTEGER PRIMARY KEY CHECK (only_row = 1),
        draft_id    TEXT    NOT NULL,
        customer_id INTEGER,
        ordered_on  TEXT,
        updated_at  INTEGER NOT NULL,
        submitting  INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS draft_lines (
        line_no    INTEGER PRIMARY KEY, -- filled in by SQLite, in the order products are added
        product_id INTEGER NOT NULL UNIQUE,
        quantity   INTEGER NOT NULL CHECK (quantity > 0)
      );
      CREATE TABLE IF NOT EXISTS write_calls (
        called_at INTEGER NOT NULL
      );
    `);
  }

  /**
   * Counts one write-tool call, or refuses it if the user has used them all.
   *
   * The window slides: it is always the last 60 seconds. A counter that reset
   * on each clock minute would allow 40 calls in a row, 20 on each side of it.
   * Refused calls aren't recorded, so retrying too soon never adds to the wait.
   */
  takeWriteCall(): WriteCallResult {
    const now = Date.now();
    const windowMs = WRITE_WINDOW_SECONDS * 1000;
    // Calls outside the window no longer matter, so there are never more than 20 rows.
    this.sql.exec("DELETE FROM write_calls WHERE called_at <= ?", now - windowMs);
    const { used, oldest } = this.sql
      .exec<{ used: number; oldest: number | null }>("SELECT count(*) AS used, min(called_at) AS oldest FROM write_calls")
      .one();
    if (used >= WRITE_LIMIT && oldest !== null) {
      // A place frees up when the oldest call leaves the window. Rounded up, so waiting this long is enough.
      return { allowed: false, retryAfterSeconds: Math.ceil((oldest + windowMs - now) / 1000) };
    }
    this.sql.exec("INSERT INTO write_calls (called_at) VALUES (?)", now);
    return { allowed: true };
  }

  /** The user's draft, or null if there isn't one. */
  getDraft(): Draft | null {
    const row = this.sql
      .exec<DraftRow>("SELECT draft_id, customer_id, ordered_on, updated_at, submitting FROM draft")
      .toArray()[0];
    if (!row) return null;
    const lines = this.sql
      .exec<{ product_id: number; quantity: number }>("SELECT product_id, quantity FROM draft_lines ORDER BY line_no")
      .toArray();
    return {
      draftId: row.draft_id,
      customerId: row.customer_id,
      orderedOn: row.ordered_on,
      lines: lines.map((l) => ({ productId: l.product_id, quantity: l.quantity })),
      updatedAt: row.updated_at,
      submitting: row.submitting === 1,
    };
  }

  /**
   * Changes the draft, starting one if there is none. Quantities are SET, not
   * added to, so a repeated call leaves the same draft. Changes all of it or none.
   */
  updateDraft(change: DraftChange): UpdateResult {
    const draft = this.getDraft();
    // Its order may already be in Neon. An edit now would be lost or ordered twice.
    if (draft?.submitting) return { status: "submitting" };

    const quantities = new Map(draft?.lines.map((l) => [l.productId, l.quantity]));
    for (const { productId, quantity } of change.lines ?? []) {
      if (quantity === 0) quantities.delete(productId);
      else quantities.set(productId, quantity);
    }
    if (quantities.size > MAX_DRAFT_LINES) return { status: "too_many_lines", max: MAX_DRAFT_LINES };

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO draft (only_row, draft_id, customer_id, ordered_on, updated_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (only_row) DO UPDATE SET
           customer_id = excluded.customer_id, ordered_on = excluded.ordered_on, updated_at = excluded.updated_at`,
        draft?.draftId ?? crypto.randomUUID(),
        change.customerId ?? draft?.customerId ?? null,
        change.orderedOn ?? draft?.orderedOn ?? null,
        now,
      );
      for (const { productId, quantity } of change.lines ?? []) {
        if (quantity === 0) this.sql.exec("DELETE FROM draft_lines WHERE product_id = ?", productId);
        else {
          this.sql.exec(
            `INSERT INTO draft_lines (product_id, quantity) VALUES (?, ?)
             ON CONFLICT (product_id) DO UPDATE SET quantity = excluded.quantity`,
            productId,
            quantity,
          );
        }
      }
    });
    this.clearIfUntouchedSince(now);
    return { status: "updated", draft: this.getDraft()! };
  }

  /** Throws the draft away. Returns the one it cleared, or null if there was none. */
  clearDraft(): Draft | null {
    const draft = this.getDraft();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM draft_lines");
      this.sql.exec("DELETE FROM draft");
    });
    // Nothing left to clear, so don't wake the object for it.
    void this.ctx.storage.deleteAlarm();
    return draft;
  }

  /**
   * Locks the draft against edits and returns it, so the tool can save it to
   * Neon. Calling it again returns the same draft with the same draftId: that
   * is how a submit that never got an answer is safely tried again.
   *
   * It counts as touching the draft, so the alarm can't clear it in the middle
   * of a submit, and there are 24 hours to try again.
   */
  beginSubmit(): Draft | null {
    const now = Date.now();
    this.sql.exec("UPDATE draft SET submitting = 1, updated_at = ?", now);
    const draft = this.getDraft();
    if (draft) this.clearIfUntouchedSince(now);
    return draft;
  }

  /**
   * The order is saved: clears the draft it came from. The id matters, because
   * a slow reply must not clear a newer draft the user has started since.
   */
  finishSubmit(draftId: string): void {
    if (this.getDraft()?.draftId === draftId) this.clearDraft();
  }

  /** The order was definitely NOT saved: unlocks the draft so the user can fix it. */
  releaseSubmit(draftId: string): void {
    this.sql.exec("UPDATE draft SET submitting = 0 WHERE draft_id = ?", draftId);
  }

  /**
   * Cloudflare calls this when the alarm is due, waking the object if need be.
   *
   * It runs at LEAST once: it can be retried after a failure, or arrive beside
   * an edit. So it never trusts that it was called at the right moment. It
   * checks the draft's own time again, and running it twice does no harm.
   */
  override alarm(): void {
    const draft = this.getDraft();
    if (!draft) return;
    if (Date.now() < draft.updatedAt + DRAFT_TTL_MS) this.clearIfUntouchedSince(draft.updatedAt);
    else this.clearDraft();
  }

  /**
   * Sets the alarm for 24 hours after the draft was last touched. An object has
   * one alarm, so this replaces the earlier one. No `await` is needed: it is
   * saved together with the draft, and the reply is held until both are.
   */
  private clearIfUntouchedSince(touchedAt: number): void {
    void this.ctx.storage.setAlarm(touchedAt + DRAFT_TTL_MS);
  }
}

import { ApiError } from "./apiClient";

// Stable client order IDs for exactly-once order submission.
//
// Lifecycle of an intent (one per distinct fingerprint, stored in localStorage
// so it survives reloads and is shared across tabs):
//   inflight   -> request sent, outcome not yet known
//   ambiguous  -> response lost or pending; the order may or may not exist
//   (removed)  -> proven success, or a proven rejection / ID conflict
//
// The engine replays the stored outcome for a repeated ID with an identical
// payload, so retrying an *ambiguous* intent with the same ID is safe. A fresh
// user action with an identical payload while an intent is unresolved is
// refused unless the caller explicitly asks to retry; it is never silently
// merged with the earlier intent, and it is never silently given a new ID.

const PREFIX = "bitdx.oi:";
export const MAX_UNRESOLVED_INTENTS = 50;

export const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function newClientOrderId(): string {
  return crypto.randomUUID();
}

/** Stable error codes returned by the backend in the JSON body `{"code": ...}`. */
export const ERR_PENDING = "client_order_pending";
export const ERR_CONFLICT = "client_order_conflict";
export const ERR_REJECTED = "order_rejected";

export type SubmitOutcome = "ambiguous" | "rejected" | "conflict";

/**
 * Classifies a failed submission. Only a proven rejection or an ID/payload
 * conflict clears the intent. Everything else keeps it, including any 4xx
 * without a recognised code and any 409 (pending/unknown) response.
 */
export function classifySubmitError(err: unknown): SubmitOutcome {
  if (!(err instanceof ApiError)) return "ambiguous";
  if (err.status === 0 || err.status >= 500) return "ambiguous";
  if (err.code === ERR_PENDING) return "ambiguous";
  if (err.code === ERR_CONFLICT) return "conflict";
  if (err.code === ERR_REJECTED) return "rejected";
  return "ambiguous";
}

export function isAmbiguousSubmitError(err: unknown): boolean {
  return classifySubmitError(err) === "ambiguous";
}

/** Thrown when an identical intent is unresolved and the caller did not ask to retry. */
export class IntentUnresolvedError extends Error {
  readonly clientOrderId: string;
  constructor(clientOrderId: string) {
    super("An identical order is unresolved. Check open orders, or retry the same order explicitly.");
    this.name = "IntentUnresolvedError";
    this.clientOrderId = clientOrderId;
  }
}

/** Thrown before sending when the intent cannot be durably recorded. Fail closed. */
export class IntentStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntentStorageError";
  }
}

type IntentState = "inflight" | "ambiguous" | "done";
type Entry = { id: string; state: IntentState; at: number };

function storage(): Storage {
  const ls = globalThis.localStorage;
  if (!ls) throw new IntentStorageError("Browser storage is unavailable; the order was not sent.");
  return ls;
}

function readEntry(key: string): Entry | undefined {
  try {
    const raw = storage().getItem(PREFIX + key);
    return raw ? (JSON.parse(raw) as Entry) : undefined;
  } catch (e) {
    if (e instanceof IntentStorageError) throw e;
    throw new IntentStorageError("Could not read order intents; the order was not sent.");
  }
}

function unresolvedCount(): number {
  const ls = storage();
  let n = 0;
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (k && k.startsWith(PREFIX)) n++;
  }
  return n;
}

function writeEntry(key: string, entry: Entry, isNew: boolean): void {
  try {
    // Never evict: an unresolved intent may be the only record of an order.
    if (isNew && unresolvedCount() >= MAX_UNRESOLVED_INTENTS) {
      throw new IntentStorageError(
        "Too many unresolved orders are recorded in this browser. Check open orders before placing more.",
      );
    }
    storage().setItem(PREFIX + key, JSON.stringify(entry));
  } catch (e) {
    if (e instanceof IntentStorageError) throw e;
    throw new IntentStorageError("Could not record the order intent; the order was not sent.");
  }
}

function removeEntry(key: string): void {
  try {
    storage().removeItem(PREFIX + key);
  } catch {
    // Best effort after an outcome is known. A stale entry blocks only an
    // identical order, and it is never auto-retried.
  }
}

// Serialise the read-decide-write step across tabs when the Web Locks API is
// available. Without it, the synchronous body below still runs without
// interleaving within one tab.
async function withLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const locks = (globalThis.navigator as { locks?: { request: (n: string, cb: () => Promise<T>) => Promise<T> } } | undefined)?.locks;
  if (locks?.request) return locks.request(`bitdx-intent:${key}`, async () => fn());
  return fn();
}

// canonicalize serialises a payload with sorted keys so that logically equal
// payloads produce the same fingerprint regardless of property order.
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

export type IntentOptions = {
  /** Explicit retry of an unresolved identical intent. Reuses its ID. */
  retry?: boolean;
};

/**
 * Runs `submit` with a stable client order ID for this fingerprint.
 *
 * - No unresolved entry: a new ID is generated and durably recorded first.
 * - Unresolved entry and no `retry`: throws IntentUnresolvedError, nothing sent.
 * - Unresolved entry with `retry`: the same ID is reused.
 * - Storage full/unavailable: throws IntentStorageError, nothing sent.
 */
export async function submitWithIntent<T>(
  fingerprint: unknown,
  submit: (clientOrderId: string) => Promise<T>,
  opts: IntentOptions = {},
): Promise<T> {
  const key = canonicalize(fingerprint);
  const id = await withLock(key, () => {
    const existing = readEntry(key);
    if (existing && existing.state !== "done" && !opts.retry) throw new IntentUnresolvedError(existing.id);
    const next: Entry = { id: existing?.id ?? newClientOrderId(), state: "inflight", at: Date.now() };
    writeEntry(key, next, !existing);
    return next.id;
  });
  try {
    const result = await submit(id);
    removeEntry(key);
    return result;
  } catch (err) {
    const outcome = classifySubmitError(err);
    if (outcome === "ambiguous") {
      await withLock(key, () => writeEntry(key, { id, state: "ambiguous", at: Date.now() }, false));
    } else {
      removeEntry(key);
    }
    throw err;
  }
}

/** Explicit user dismissal of an unresolved intent (after checking open orders). */
export function dismissIntent(fingerprint: unknown): void {
  removeEntry(canonicalize(fingerprint));
}

export function unresolvedIntentCount(): number {
  return unresolvedCount();
}

/**
 * Cancels an order and then places its replacement, without ever cancelling
 * twice or replacing after an uncertain cancel.
 *
 * - The cancel outcome is recorded under its own key. A recorded successful
 *   cancel is never repeated, so a retry skips straight to the replacement.
 * - An ambiguous cancel stops the flow: no replacement is placed. A retry
 *   re-issues only the cancel; the engine treats a repeated cancel safely.
 * - The replacement is a normal intent, so a lost replacement response is
 *   retried with the same ID instead of creating a second replacement.
 */
export async function cancelAndReplace<T>(
  orderId: string,
  replaceFingerprint: unknown,
  cancel: () => Promise<unknown>,
  replace: (clientOrderId: string) => Promise<T>,
  opts: IntentOptions = {},
): Promise<T> {
  const cancelKey = canonicalize({ kind: "modify-cancel", orderId });
  const needsCancel = await withLock(cancelKey, () => {
    const rec = readEntry(cancelKey);
    if (rec?.state === "done") return false;
    if (rec && !opts.retry) throw new IntentUnresolvedError(orderId);
    writeEntry(cancelKey, { id: orderId, state: "inflight", at: Date.now() }, !rec);
    return true;
  });
  if (needsCancel) {
    try {
      await cancel();
    } catch (err) {
      if (classifySubmitError(err) === "ambiguous") {
        await withLock(cancelKey, () => writeEntry(cancelKey, { id: orderId, state: "ambiguous", at: Date.now() }, false));
      } else {
        removeEntry(cancelKey);
      }
      throw err;
    }
    await withLock(cancelKey, () => writeEntry(cancelKey, { id: orderId, state: "done", at: Date.now() }, false));
  }
  try {
    const result = await submitWithIntent(replaceFingerprint, replace, opts);
    removeEntry(cancelKey);
    return result;
  } catch (err) {
    if (classifySubmitError(err) !== "ambiguous") removeEntry(cancelKey);
    throw err;
  }
}

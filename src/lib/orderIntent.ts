import { ApiError } from "./apiClient";

// A stable client order ID is generated before the first submission of a
// user action and reused for every retry of that same action. The engine
// replays the stored outcome for a repeated ID with an identical payload, so
// a retry after a lost response cannot create a second order.

const STORAGE_KEY = "bitdx.pendingOrderIntent";
const MAX_ENTRIES = 50;

export const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function newClientOrderId(): string {
  return crypto.randomUUID();
}

// Only errors where the server may have accepted the order count as
// ambiguous. 4xx responses (including 429, which the backend returns before
// submission) are definitive and must not be retried with the same ID.
export function isAmbiguousSubmitError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  return err.status === 0 || err.status >= 500;
}

type IntentMap = Record<string, { id: string; at: number }>;

function readMap(): IntentMap {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as IntentMap) : {};
  } catch {
    return {};
  }
}

function writeMap(map: IntentMap): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: the ID still lives for this page session via the
    // in-memory fallback below.
  }
}

const memoryMap: IntentMap = {};

function load(): IntentMap {
  const stored = readMap();
  return Object.keys(stored).length ? stored : memoryMap;
}

function save(map: IntentMap): void {
  const entries = Object.entries(map).sort((a, b) => a[1].at - b[1].at).slice(-MAX_ENTRIES);
  const trimmed = Object.fromEntries(entries);
  for (const k of Object.keys(memoryMap)) delete memoryMap[k];
  Object.assign(memoryMap, trimmed);
  writeMap(trimmed);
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

/**
 * Runs `submit` with a stable client order ID for this intent.
 *
 * - A user action whose fingerprint has a pending ID reuses that ID, so an
 *   uncertain earlier attempt is retried with the identical ID and payload.
 * - The entry is cleared on success or on a definitive (non-ambiguous)
 *   rejection, so the next user action gets a fresh ID.
 * - On an ambiguous failure the entry is kept and the error is rethrown.
 */
export async function submitWithIntent<T>(
  fingerprint: unknown,
  submit: (clientOrderId: string) => Promise<T>,
): Promise<T> {
  const key = canonicalize(fingerprint);
  const map = load();
  const existing = map[key];
  const id = existing?.id ?? newClientOrderId();
  if (!existing) {
    map[key] = { id, at: Date.now() };
    save(map);
  }
  try {
    const result = await submit(id);
    clear(key);
    return result;
  } catch (err) {
    if (!isAmbiguousSubmitError(err)) clear(key);
    throw err;
  }
}

function clear(key: string): void {
  const map = load();
  delete map[key];
  save(map);
}

export function pendingIntentCount(): number {
  return Object.keys(load()).length;
}

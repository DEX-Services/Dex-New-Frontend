import { useState } from "react";
import type { UnresolvedIntent } from "@/lib/orderIntent";
import { isRetryable } from "@/lib/orderIntent";
import type { useOrders } from "@/lib/useOrders";

type Orders = ReturnType<typeof useOrders>;

const STATE_LABEL: Record<UnresolvedIntent["state"], string> = {
  inflight: "Sending or interrupted",
  ambiguous: "Outcome unknown",
  conflict: "Conflicts with a stored order",
};

/**
 * Lists orders whose outcome is unknown. New orders stay blocked until each one
 * is retried (the engine returns its original result) or dismissed after the
 * user has checked open orders.
 */
export function UnresolvedOrdersBanner({ orders }: { orders: Orders }) {
  const { unresolved, unresolvedError, retryUnresolved, dismissUnresolved } = orders;
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  if (unresolvedError) {
    return (
      <div role="alert" className="glass rounded-lg px-3 py-2 text-xs text-destructive">
        {unresolvedError} New orders are blocked until storage is readable.
      </div>
    );
  }
  if (unresolved.length === 0) return null;

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setMessage(null);
    try {
      await fn();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Request failed.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div role="status" className="glass rounded-lg px-3 py-2 text-xs space-y-1">
      <div className="font-medium">
        {unresolved.length} order{unresolved.length > 1 ? "s" : ""} need checking. New orders are blocked until resolved.
      </div>
      {unresolved.map((u) => {
        const retryable = isRetryable(u);
        return (
          <div key={u.key} className="flex items-center gap-2 flex-wrap">
            <span className="font-mono">{u.id || "(no id)"}</span>
            <span>{u.kind}</span>
            <span className="text-muted-foreground">{STATE_LABEL[u.state]}</span>
            <span className="text-muted-foreground">{new Date(u.at).toLocaleString()}</span>
            <button
              type="button"
              className="underline disabled:opacity-50"
              disabled={!retryable || busy !== null}
              title={retryable ? "Re-send with the same order ID" : "Cannot be retried; check open orders and dismiss"}
              onClick={() => run(u.key, () => retryUnresolved(u))}
            >
              Retry
            </button>
            <button
              type="button"
              className="underline disabled:opacity-50"
              disabled={busy !== null}
              onClick={() => {
                if (window.confirm("Dismiss only after checking open orders and positions. Dismissing does not cancel anything. Continue?")) {
                  run(u.key, () => dismissUnresolved(u));
                }
              }}
            >
              Dismiss
            </button>
          </div>
        );
      })}
      {message && <div role="alert" className="text-destructive">{message}</div>}
    </div>
  );
}

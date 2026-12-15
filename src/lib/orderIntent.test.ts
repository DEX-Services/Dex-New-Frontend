import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ApiError, submitAttachedOrder, submitOrder, type SubmitOrderParams } from "./apiClient";
import {
  IntentStorageError,
  IntentUnresolvedError,
  MAX_UNRESOLVED_INTENTS,
  canonicalize,
  cancelAndReplace,
  classifySubmitError,
  submitWithIntent,
  unresolvedIntentCount,
} from "./orderIntent";
import { estimateBudgetNotional, estimateBudgetQuantity } from "./budgetOrder";

const FP = { kind: "place", symbol: "BTC-BI2XUSD", side: "BUY", qty: "1" };
const pending = () => new ApiError(409, "pending", undefined, "client_order_pending");
const conflict = () => new ApiError(409, "conflict", undefined, "client_order_conflict");
const rejected = () => new ApiError(400, "insufficient margin", undefined, "order_rejected");

describe("classifySubmitError", () => {
  it("keeps the intent for pending, unknown, network and 5xx outcomes", () => {
    expect(classifySubmitError(pending())).toBe("ambiguous");
    expect(classifySubmitError(new ApiError(409, "unknown"))).toBe("ambiguous");
    expect(classifySubmitError(new ApiError(0, "network"))).toBe("ambiguous");
    expect(classifySubmitError(new ApiError(503, "down"))).toBe("ambiguous");
  });

  it("does not clear on a 4xx without a proven code", () => {
    expect(classifySubmitError(new ApiError(400, "bad"))).toBe("ambiguous");
    expect(classifySubmitError(new ApiError(429, "slow"))).toBe("ambiguous");
  });

  it("clears only on a proven rejection or a conflict", () => {
    expect(classifySubmitError(rejected())).toBe("rejected");
    expect(classifySubmitError(conflict())).toBe("conflict");
  });
});

describe("submitWithIntent", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the ID on a 409 pending response and reuses it on explicit retry", async () => {
    const seen: string[] = [];
    await expect(submitWithIntent(FP, async (id) => { seen.push(id); throw pending(); })).rejects.toBeInstanceOf(ApiError);
    expect(unresolvedIntentCount()).toBe(1);
    await submitWithIntent(FP, async (id) => { seen.push(id); return "ok"; }, { retry: true });
    expect(seen[0]).toBe(seen[1]);
    expect(unresolvedIntentCount()).toBe(0);
  });

  it("clears on a proven rejection so the next attempt gets a new ID", async () => {
    const seen: string[] = [];
    await expect(submitWithIntent(FP, async (id) => { seen.push(id); throw rejected(); })).rejects.toBeInstanceOf(ApiError);
    await submitWithIntent(FP, async (id) => { seen.push(id); return "ok"; });
    expect(seen[0]).not.toBe(seen[1]);
  });

  it("refuses a fresh identical action while unresolved, without sending", async () => {
    const submit = vi.fn(async () => { throw new ApiError(0, "lost"); });
    await expect(submitWithIntent(FP, submit)).rejects.toBeInstanceOf(ApiError);
    await expect(submitWithIntent(FP, submit)).rejects.toBeInstanceOf(IntentUnresolvedError);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("gives a deliberate new identical order a new ID after the earlier one succeeded", async () => {
    const seen: string[] = [];
    await submitWithIntent(FP, async (id) => { seen.push(id); return "ok"; });
    await submitWithIntent(FP, async (id) => { seen.push(id); return "ok"; });
    expect(seen[0]).not.toBe(seen[1]);
  });

  it("lets only one of two concurrent identical submissions send (second tab / double click)", async () => {
    const submit = vi.fn(async (_id: string) => new Promise((r) => setTimeout(() => r("ok"), 5)));
    const results = await Promise.allSettled([submitWithIntent(FP, submit), submitWithIntent(FP, submit)]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === "rejected")[0]).toMatchObject({
      reason: expect.any(IntentUnresolvedError),
    });
  });

  it("survives a reload: the stored intent is still reusable with retry", async () => {
    const seen: string[] = [];
    await expect(submitWithIntent(FP, async (id) => { seen.push(id); throw new ApiError(0, "lost"); })).rejects.toBeInstanceOf(ApiError);
    // A fresh page load has no in-memory state; only localStorage remains.
    await submitWithIntent(FP, async (id) => { seen.push(id); return "ok"; }, { retry: true });
    expect(seen[1]).toBe(seen[0]);
  });

  it("refuses to send when storage is full and never evicts unresolved intents", async () => {
    for (let i = 0; i < MAX_UNRESOLVED_INTENTS; i++) {
      await expect(submitWithIntent({ n: i }, async () => { throw new ApiError(0, "lost"); })).rejects.toBeInstanceOf(ApiError);
    }
    const submit = vi.fn(async () => "ok");
    await expect(submitWithIntent({ n: "extra" }, submit)).rejects.toBeInstanceOf(IntentStorageError);
    expect(submit).not.toHaveBeenCalled();
    expect(unresolvedIntentCount()).toBe(MAX_UNRESOLVED_INTENTS);
    await expect(submitWithIntent({ n: 0 }, submit)).rejects.toBeInstanceOf(IntentUnresolvedError);
  });

  it("fails closed when storage is unavailable", async () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    const submit = vi.fn(async () => "ok");
    await expect(submitWithIntent(FP, submit)).rejects.toBeInstanceOf(IntentStorageError);
    expect(submit).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("fingerprints are order-independent but distinguish values", () => {
    expect(canonicalize({ a: 1, b: "x" })).toBe(canonicalize({ b: "x", a: 1 }));
    expect(canonicalize({ a: "1" })).not.toBe(canonicalize({ a: 1 }));
  });
});

describe("cancelAndReplace", () => {
  beforeEach(() => localStorage.clear());

  const fp = { kind: "modify", cancelled: "o1", qty: "2" };

  it("does not replace after an ambiguous cancel; retry re-cancels but does not replace twice", async () => {
    const cancel = vi.fn()
      .mockRejectedValueOnce(new ApiError(0, "lost"))
      .mockResolvedValueOnce({});
    const replace = vi.fn(async () => "replaced");
    await expect(cancelAndReplace("o1", fp, cancel, replace)).rejects.toBeInstanceOf(ApiError);
    expect(replace).not.toHaveBeenCalled();
    await expect(cancelAndReplace("o1", fp, cancel, replace, { retry: true })).resolves.toBe("replaced");
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("never cancels again once the cancel succeeded, even if the replacement was uncertain", async () => {
    const cancel = vi.fn(async () => ({}));
    const ids: string[] = [];
    const replace = vi.fn(async (id: string) => {
      ids.push(id);
      if (ids.length === 1) throw new ApiError(0, "lost");
      return "replaced";
    });
    await expect(cancelAndReplace("o1", fp, cancel, replace)).rejects.toBeInstanceOf(ApiError);
    await expect(cancelAndReplace("o1", fp, cancel, replace, { retry: true })).resolves.toBe("replaced");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(ids[0]).toBe(ids[1]);
  });

  it("does not place a replacement when the cancel is definitively rejected", async () => {
    const cancel = vi.fn(async () => { throw rejected(); });
    const replace = vi.fn(async () => "replaced");
    await expect(cancelAndReplace("o1", fp, cancel, replace)).rejects.toBeInstanceOf(ApiError);
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it("refuses a fresh modify while the previous replacement is unresolved", async () => {
    const cancel = vi.fn(async () => ({}));
    const replace = vi.fn(async () => { throw new ApiError(0, "lost"); });
    await expect(cancelAndReplace("o1", fp, cancel, replace)).rejects.toBeInstanceOf(ApiError);
    await expect(cancelAndReplace("o1", fp, cancel, replace)).rejects.toBeInstanceOf(IntentUnresolvedError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
  });
});

describe("budget estimate", () => {
  it("matches the engine example at 50k and 55k", () => {
    expect(estimateBudgetNotional(10, 10, 0.001)).toBeCloseTo(99.0099, 3);
    expect(estimateBudgetQuantity(10, 50000, 10, 0.001, 0.000001)).toBe(0.00198);
    expect(estimateBudgetQuantity(10, 55000, 10, 0.001, 0.000001)).toBe(0.0018);
  });

  it("floors to the lot size and returns 0 for invalid inputs", () => {
    expect(estimateBudgetQuantity(10, 50000, 10, 0.001, 0.001)).toBe(0.001);
    expect(estimateBudgetQuantity(0, 50000, 10, 0.001, 0.000001)).toBe(0);
    expect(estimateBudgetQuantity(10, 0, 10, 0.001, 0.000001)).toBe(0);
  });
});

describe("submitOrder budget and ID fields", () => {
  const budgetParams: SubmitOrderParams = {
    account: "acct", symbol: "BTC-BI2XUSD", market: "FUTURES", side: "BUY",
    type: "MARKET", qty: "", budget: "10", leverage: 10, marginMode: "ISOLATED",
  };
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      text: async () => JSON.stringify({ orderId: "o1", status: "FILLED", filled: "0", trades: 0 }),
    });
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sends budget and clientOrderId, without account", async () => {
    await submitOrder({ ...budgetParams, clientOrderId: "abc-1" });
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body).toMatchObject({ budget: "10", clientOrderId: "abc-1", qty: "", leverage: 10 });
    expect(body).not.toHaveProperty("account");
  });

  it("rejects an invalid client order ID and a budget combined with qty, without sending", () => {
    expect(() => submitOrder({ ...budgetParams, clientOrderId: "bad id!" })).toThrow();
    expect(() => submitOrder({ ...budgetParams, qty: "1" })).toThrow(/must not also specify qty/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a budget on an attached order and sends no request", () => {
    const tp = { ...budgetParams, type: "LIMIT" as const, price: "60000", qty: "1", budget: undefined };
    expect(() => submitAttachedOrder(budgetParams, tp)).toThrow(/cannot be attached/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("puts the ID on the parent only, not on attached legs", async () => {
    const parent = { ...budgetParams, budget: undefined, qty: "1", type: "LIMIT" as const, price: "50000", clientOrderId: "parent-1" };
    const tp = { ...parent, side: "SELL" as const, price: "60000", clientOrderId: "leg-1" };
    await submitAttachedOrder(parent, tp);
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.parent.clientOrderId).toBe("parent-1");
    expect(body.takeProfit).not.toHaveProperty("clientOrderId");
  });
});

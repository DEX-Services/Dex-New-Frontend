import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ApiError, submitAttachedOrder, submitOrder, type SubmitOrderParams } from "./apiClient";
import { canonicalize, isAmbiguousSubmitError, pendingIntentCount, submitWithIntent } from "./orderIntent";
import { estimateBudgetNotional, estimateBudgetQuantity } from "./budgetOrder";

const budgetParams: SubmitOrderParams = {
  account: "acct", symbol: "BTC-BI2XUSD", market: "FUTURES", side: "BUY",
  type: "MARKET", qty: "", budget: "10", leverage: 10, marginMode: "ISOLATED",
};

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

describe("canonicalize", () => {
  it("is independent of key order and distinguishes values", () => {
    expect(canonicalize({ a: 1, b: "x" })).toBe(canonicalize({ b: "x", a: 1 }));
    expect(canonicalize({ a: "1" })).not.toBe(canonicalize({ a: 1 }));
  });
});

describe("isAmbiguousSubmitError", () => {
  it("treats 5xx and network failures as ambiguous, 4xx as definitive", () => {
    expect(isAmbiguousSubmitError(new ApiError(0, "network"))).toBe(true);
    expect(isAmbiguousSubmitError(new ApiError(503, "down"))).toBe(true);
    expect(isAmbiguousSubmitError(new ApiError(400, "bad"))).toBe(false);
    expect(isAmbiguousSubmitError(new ApiError(429, "slow"))).toBe(false);
  });
});

describe("submitWithIntent", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("reuses the same ID for a retry after an ambiguous failure", async () => {
    const seen: string[] = [];
    const fp = { symbol: "X", side: "BUY", qty: "1" };
    await expect(submitWithIntent(fp, async (id) => { seen.push(id); throw new ApiError(0, "lost"); }))
      .rejects.toBeInstanceOf(ApiError);
    expect(pendingIntentCount()).toBe(1);
    await submitWithIntent(fp, async (id) => { seen.push(id); return "ok"; });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect(pendingIntentCount()).toBe(0);
  });

  it("uses a fresh ID after a definitive rejection", async () => {
    const seen: string[] = [];
    const fp = { symbol: "X", side: "SELL", qty: "1" };
    await expect(submitWithIntent(fp, async (id) => { seen.push(id); throw new ApiError(400, "bad"); }))
      .rejects.toBeInstanceOf(ApiError);
    await submitWithIntent(fp, async (id) => { seen.push(id); return "ok"; });
    expect(seen[0]).not.toBe(seen[1]);
    expect(pendingIntentCount()).toBe(0);
  });
});

describe("submitOrder budget and ID fields", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      text: async () => JSON.stringify({ orderId: "o1", status: "FILLED", filled: "0", trades: 0 }),
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends budget and clientOrderId, without account", async () => {
    await submitOrder({ ...budgetParams, clientOrderId: "abc-1" });
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body).toMatchObject({ budget: "10", clientOrderId: "abc-1", qty: "", leverage: 10 });
    expect(body).not.toHaveProperty("account");
  });

  it("rejects an invalid client order ID without sending", () => {
    expect(() => submitOrder({ ...budgetParams, clientOrderId: "bad id!" })).toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects a budget combined with a quantity", () => {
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

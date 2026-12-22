import { describe, expect, it } from "vitest";
import { MemoryKV, MemoryVectorIndex, ResponseCache, DEFAULT_CACHE, signature, type Embedder } from "../src/core/cache";
import { handle, type GovernorClient, type LedgerRow, type Provider } from "../src/core/gateway";
import { Governor } from "../src/core/governor";
import { route } from "../src/core/router";
import type { ChatRequest, ChatResponse } from "../src/core/types";

const user = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({ messages: [{ role: "user", content }], ...extra });

// Toy embedder: bag of words, enough to exercise the semantic path deterministically.
const bow: Embedder = {
  async embed(texts) {
    const vocab = ["cancel", "stop", "subscription", "plan", "order", "refund", "reset", "password", "how", "my", "i", "do"];
    return texts.map(t => vocab.map(w => (t.toLowerCase().match(new RegExp(`\\b${w}\\b`, "g")) ?? []).length));
  },
};

class FakeProvider implements Provider {
  calls: string[] = [];
  fail = false;
  async complete(model: string, req: ChatRequest): Promise<ChatResponse> {
    if (this.fail) throw new Error("boom");
    this.calls.push(model);
    return { id: "r", model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "end_turn" }],
      usage: { prompt_tokens: 1000, completion_tokens: 500 } };
  }
}

function localGovernor(cfg = { ratePerMin: 600, burst: 100, monthlyBudgetUsd: 100 }): GovernorClient & { g: Governor } {
  const g = new Governor(cfg);
  return { g, admit: async (_t, est) => g.admit(est), settle: async (_t, id, a) => g.settle(id, a) };
}

function deps(over: Partial<{ provider: FakeProvider; governor: GovernorClient; cache: ResponseCache }> = {}) {
  const rows: LedgerRow[] = [];
  const provider = over.provider ?? new FakeProvider();
  return {
    rows, provider,
    d: {
      provider,
      cache: over.cache ?? new ResponseCache(new MemoryKV(), new MemoryVectorIndex(), bow, { ...DEFAULT_CACHE, semantic: true, threshold: 0.75, entities: ["order", "subscription"] }),
      governor: over.governor ?? localGovernor(),
      ledger: { record: async (r: LedgerRow) => { rows.push(r); } },
    },
  };
}

describe("router", () => {
  it("sends short lookups and classification to the light model", () => {
    expect(route(user("What are your support hours?")).tier).toBe("light");
    expect(route(user("Classify this ticket as billing, bug or other: app crashes on login")).tier).toBe("light");
  });
  it("sends code, reasoning, tools and long prompts to the heavy model", () => {
    expect(route(user("Write a Python function that merges overlapping intervals")).tier).toBe("heavy");
    expect(route(user("Design a migration plan from Postgres to BigQuery and explain the trade-offs")).tier).toBe("heavy");
    expect(route(user("hi", { tools: [{}] })).tier).toBe("heavy");
    expect(route(user("x".repeat(20000))).tier).toBe("heavy");
  });
  it("honors overrides and pinned models", () => {
    expect(route(user("hi"), undefined, "heavy").tier).toBe("heavy");
    expect(route(user("hi", { model: "claude-opus-5-5" })).reasons).toEqual(["pinned-model"]);
  });
});

describe("cache", () => {
  it("entity signature separates different orders and different objects", () => {
    expect(signature("refund order 1234", ["order"])).not.toBe(signature("refund order 5678", ["order"]));
    expect(signature("cancel my order", ["order", "subscription"])).not.toBe(signature("cancel my subscription", ["order", "subscription"]));
    expect(signature("How do I cancel my order?", ["order"])).toBe(signature("how can i cancel the order", ["order"]));
  });

  it("serves exact and semantic hits, and the entity guard blocks a near-miss", async () => {
    const { d, provider } = deps();
    await handle("t", user("How do I cancel my subscription?"), d);
    const exact = await handle("t", user("how do i cancel my   subscription?"), d);
    expect(exact.headers["x-gateway-cache"]).toBe("exact");
    const sem = await handle("t", user("How do I stop my subscription?"), d);
    expect(sem.headers["x-gateway-cache"]).toBe("semantic");
    const near = await handle("t", user("How do I cancel my order?"), d);
    expect(near.headers["x-gateway-cache"]).toBe("miss");
    expect(provider.calls.length).toBe(2);
  });

  it("is scoped per tenant and bypassed for sampled requests", async () => {
    const { d } = deps();
    await handle("a", user("How do I cancel my subscription?"), d);
    expect((await handle("b", user("How do I cancel my subscription?"), d)).headers["x-gateway-cache"]).toBe("miss");
    expect((await handle("a", user("How do I cancel my subscription?", { temperature: 1 }), d)).headers["x-gateway-cache"]).toBe("bypass");
  });
});

describe("gateway accounting and limits", () => {
  it("logs cost, heavy-model baseline and savings per request", async () => {
    const { d, rows } = deps();
    await handle("t", user("What are your support hours?"), d);
    const r = rows[0];
    expect(r.model).toBe("claude-haiku-5-5");
    expect(r.cost_usd).toBeCloseTo((1000 * 0.1 + 500 * 0.5) / 1e6);
    expect(r.baseline_usd).toBeCloseTo((1000 * 4 + 500 * 20) / 1e6);
    expect(r.saved_usd).toBeCloseTo(r.baseline_usd - r.cost_usd);
  });

  it("returns 402 once the monthly budget would be exceeded", async () => {
    const gov = localGovernor({ ratePerMin: 600, burst: 100, monthlyBudgetUsd: 0.05 });
    const { d } = deps({ governor: gov });
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await handle("t", user(`Write a Python function number ${i}`), d)).status);
    expect(statuses).toContain(402);
    expect(gov.g.s.spent).toBeLessThanOrEqual(0.05);
  });

  it("returns 429 with retry-after when the bucket is empty", async () => {
    const { d } = deps({ governor: localGovernor({ ratePerMin: 60, burst: 2, monthlyBudgetUsd: 100 }) });
    await handle("t", user("q1"), d);
    await handle("t", user("q2"), d);
    const r = await handle("t", user("q3"), d);
    expect(r.status).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("releases the reservation when the provider fails", async () => {
    const gov = localGovernor();
    const provider = new FakeProvider(); provider.fail = true;
    const { d } = deps({ governor: gov, provider });
    expect((await handle("t", user("hello"), d)).status).toBe(502);
    expect(gov.g.committed()).toBe(0);
  });
});

describe("semantic eligibility", () => {
  it("templated prompts with a pasted payload only get exact matches", async () => {
    const { d, provider } = deps();
    await handle("t", user("Classify this ticket. Reply with only the label.\n\nTicket: charged twice"), d);
    const r = await handle("t", user("Classify this ticket. Reply with only the label.\n\nTicket: app crashes"), d);
    expect(r.headers["x-gateway-cache"]).toBe("miss");
    expect(provider.calls.length).toBe(2);
  });
});

describe("defaults", () => {
  it("semantic matching is off unless a route opts in", async () => {
    const cache = new ResponseCache(new MemoryKV(), new MemoryVectorIndex(), bow);
    const { d } = deps({ cache });
    await handle("t", user("How do I cancel my subscription?"), d);
    expect((await handle("t", user("How do I stop my subscription?"), d)).headers["x-gateway-cache"]).toBe("miss");
    expect((await handle("t", user("How do I cancel my subscription?"), d)).headers["x-gateway-cache"]).toBe("exact");
  });
});

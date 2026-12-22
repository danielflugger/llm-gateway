import { describe, expect, it } from "vitest";
import { DEFAULT_CACHE, MemoryKV, MemoryVectorIndex, ResponseCache } from "../src/core/cache";
import { handle, handleStream, type LedgerRow, type Provider } from "../src/core/gateway";
import { Governor } from "../src/core/governor";
import { CircuitBreaker, FallbackProvider, UpstreamError } from "../src/core/resilience";
import type { ChatRequest, ChatResponse, StreamChunk } from "../src/core/types";
import { validateRequest } from "../src/core/validate";

const user = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({ messages: [{ role: "user", content }], ...extra });

/** Scriptable upstream: per-model failure status, streaming with fixed chunks. */
class Upstream implements Provider {
  calls: string[] = [];
  failWith: Record<string, number | undefined> = {};
  streamFailAfterFirst = false;
  async complete(model: string, _req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(model);
    const st = this.failWith[model];
    if (st) throw new UpstreamError(`status ${st}`, st);
    return { id: "r", model, choices: [{ index: 0, message: { role: "assistant", content: `answer from ${model}` }, finish_reason: "end_turn" }],
      usage: { prompt_tokens: 1000, completion_tokens: 500 } };
  }
  async stream(model: string, _req: ChatRequest) {
    this.calls.push(model);
    const st = this.failWith[model];
    const failLate = this.streamFailAfterFirst;
    async function* chunks(): AsyncIterable<StreamChunk> {
      if (st) throw new UpstreamError(`status ${st}`, st);
      yield { delta: "Hel" };
      if (failLate) throw new UpstreamError("connection reset", 502);
      yield { delta: "lo" };
      yield { usage: { prompt_tokens: 1000, completion_tokens: 500 }, finish_reason: "end_turn" };
    }
    return { model, chunks: chunks() };
  }
}

function setup(provider: Provider, extra: Record<string, unknown> = {}) {
  const rows: LedgerRow[] = [];
  const g = new Governor({ ratePerMin: 600, burst: 100, monthlyBudgetUsd: 100 });
  const deps = {
    provider,
    cache: new ResponseCache(new MemoryKV(), new MemoryVectorIndex(), null, DEFAULT_CACHE),
    governor: { admit: async (_t: string, e: number) => g.admit(e), settle: async (_t: string, id: string, a: number) => g.settle(id, a) },
    ledger: { record: async (r: LedgerRow) => { rows.push(r); } },
    ...extra,
  };
  return { deps, rows, g };
}

async function readAll(body: unknown): Promise<string> {
  const r = (body as ReadableStream<Uint8Array>).getReader();
  let s = "";
  for (;;) { const { done, value } = await r.read(); if (done) return s; s += new TextDecoder().decode(value); }
}

describe("fallback and circuit breaker", () => {
  const chains = { "claude-opus-5-5": ["claude-sonnet-5-5"], "claude-haiku-5-5": ["claude-sonnet-5-5"] };

  it("fails over on overload and bills the model that answered", async () => {
    const up = new Upstream(); up.failWith["claude-opus-5-5"] = 529;
    const { deps, rows } = setup(new FallbackProvider(up, chains));
    const out = await handle("t", user("Write a Python function that parses dates"), deps);
    expect(out.status).toBe(200);
    expect(out.headers["x-gateway-model"]).toBe("claude-sonnet-5-5");
    expect(out.headers["x-gateway-fallback-from"]).toBe("claude-opus-5-5");
    expect(rows[0].model).toBe("claude-sonnet-5-5");
    expect(rows[0].cost_usd).toBeCloseTo((1000 * 2 + 500 * 10) / 1e6);
  });

  it("does not fail over on a bad request", async () => {
    const up = new Upstream(); up.failWith["claude-haiku-5-5"] = 400;
    const { deps } = setup(new FallbackProvider(up, chains));
    expect((await handle("t", user("hi"), deps)).status).toBe(502);
    expect(up.calls).toEqual(["claude-haiku-5-5"]);
  });

  it("opens after repeated failures, skips the model, then lets one trial through", async () => {
    let t = 0;
    const br = new CircuitBreaker({ failures: 2, windowMs: 1000, cooldownMs: 5000 }, () => t);
    const up = new Upstream(); up.failWith["claude-haiku-5-5"] = 503;
    const p = new FallbackProvider(up, chains, br);
    await p.complete("claude-haiku-5-5", user("a"));
    await p.complete("claude-haiku-5-5", user("b"));
    expect(br.state("claude-haiku-5-5")).toBe("open");
    up.calls = [];
    await p.complete("claude-haiku-5-5", user("c"));
    expect(up.calls).toEqual(["claude-sonnet-5-5"]);          // skipped while open
    t = 6000; up.failWith["claude-haiku-5-5"] = undefined;
    expect(br.state("claude-haiku-5-5")).toBe("half-open");
    expect((await p.complete("claude-haiku-5-5", user("d"))).model).toBe("claude-haiku-5-5");
    expect(br.state("claude-haiku-5-5")).toBe("closed");
  });
});

describe("streaming", () => {
  it("emits OpenAI-style chunks and settles real usage at the end", async () => {
    const { deps, rows, g } = setup(new Upstream());
    const out = await handleStream("t", user("hi", { stream: true }), deps);
    expect(out.headers["content-type"]).toBe("text/event-stream");
    const text = await readAll(out.body);
    const events = text.split("\n\n").filter(Boolean).map(e => e.slice(6));
    expect(events.at(-1)).toBe("[DONE]");
    const parsed = events.slice(0, -1).map(e => JSON.parse(e));
    expect(parsed.map(p => p.choices[0].delta.content ?? "").join("")).toBe("Hello");
    expect(parsed[0].object).toBe("chat.completion.chunk");
    expect(rows[0].completion_tokens).toBe(500);
    expect(g.s.spent).toBeCloseTo(rows[0].cost_usd);
    expect(g.committed()).toBeCloseTo(g.s.spent);             // reservation released
  });

  it("replays a cached answer as a stream", async () => {
    const up = new Upstream();
    const { deps } = setup(up);
    await readAll((await handleStream("t", user("hi", { stream: true }), deps)).body);
    const again = await handleStream("t", user("hi", { stream: true }), deps);
    expect(again.headers["x-gateway-cache"]).toBe("exact");
    expect(await readAll(again.body)).toContain("Hello");
    expect(up.calls.length).toBe(1);
  });

  it("fails over before the first chunk, passes errors through after it", async () => {
    const up = new Upstream(); up.failWith["claude-haiku-5-5"] = 529;
    const { deps } = setup(new FallbackProvider(up, { "claude-haiku-5-5": ["claude-sonnet-5-5"] }));
    const out = await handleStream("t", user("hi", { stream: true }), deps);
    expect(out.headers["x-gateway-model"]).toBe("claude-sonnet-5-5");
    const t = await readAll(out.body);
    expect(t).toContain('"content":"Hel"');
    expect(t).toContain("[DONE]");

    const late = new Upstream(); late.streamFailAfterFirst = true;
    const s2 = setup(late);
    const text = await readAll((await handleStream("t", user("hello there", { stream: true }), s2.deps)).body);
    expect(text).toContain("upstream_error");
    expect(s2.g.committed()).toBeCloseTo(s2.g.s.spent);       // still settled
  });
});

describe("idempotency", () => {
  it("replays the first response for a retried key and never charges twice", async () => {
    const up = new Upstream();
    const { deps, g } = setup(up, { idempotency: new MemoryKV() });
    const a = await handle("t", user("Write a Python function that sorts"), deps, { idempotencyKey: "k1" });
    const spent = g.s.spent;
    const b = await handle("t", user("Write a Python function that sorts"), deps, { idempotencyKey: "k1" });
    expect(b.headers["x-gateway-idempotent-replay"]).toBe("true");
    expect(b.body).toEqual(a.body);
    expect(up.calls.length).toBe(1);
    expect(g.s.spent).toBe(spent);
    const c = await handle("t", user("something else"), deps, { idempotencyKey: "k1" });
    expect(c.status).toBe(409);
  });
});

describe("validation and tenant policy", () => {
  it("rejects malformed requests with OpenAI-style errors", async () => {
    expect(validateRequest({ messages: [] })).toMatch(/non-empty/);
    expect(validateRequest({ messages: [{ role: "tool", content: "x" }] })).toMatch(/role/);
    expect(validateRequest({ messages: [{ role: "user", content: 5 }] })).toMatch(/string/);
    expect(validateRequest({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] })).toMatch(/last/);
    expect(validateRequest({ messages: [{ role: "user", content: "a" }], max_tokens: 0 })).toMatch(/max_tokens/);
    expect(validateRequest({ messages: [{ role: "user", content: "a" }] })).toBeNull();
    const { deps } = setup(new Upstream());
    const out = await handle("t", { messages: [] } as unknown as ChatRequest, deps);
    expect(out.status).toBe(400);
    expect((out.body as { error: { type: string } }).error.type).toBe("invalid_request_error");
  });

  it("a light-only tenant never reaches the heavy model", async () => {
    const up = new Upstream();
    const { deps } = setup(up, { policy: { maxTier: "light" } });
    const out = await handle("t", user("Design a migration plan and explain the trade-offs"), deps);
    expect(up.calls).toEqual(["claude-haiku-5-5"]);
    expect(out.headers["x-gateway-route-reasons"]).toContain("policy:max-light");
  });
});

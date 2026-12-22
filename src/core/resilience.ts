import type { Provider } from "./gateway";
import type { ChatRequest, ChatResponse, StreamChunk } from "./types";

/** Error from an upstream call, with enough detail to decide whether to fail over. */
export class UpstreamError extends Error {
  constructor(message: string, public status?: number) { super(message); }
}

/** 408/409/429/5xx and network/timeouts are worth trying elsewhere; 4xx request errors are not. */
export function retryable(e: unknown): boolean {
  const status = (e as { status?: number })?.status;
  if (status === undefined) return true;                 // network error, timeout
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export interface BreakerConfig { failures: number; windowMs: number; cooldownMs: number }
export const DEFAULT_BREAKER: BreakerConfig = { failures: 3, windowMs: 30_000, cooldownMs: 60_000 };

/** Per-model circuit breaker: after N retryable failures inside the window the model
 *  is skipped for a cooldown, then one trial request is let through (half-open). */
export class CircuitBreaker {
  private fails = new Map<string, number[]>();
  private openUntil = new Map<string, number>();
  constructor(public cfg: BreakerConfig = DEFAULT_BREAKER, private now: () => number = Date.now) {}

  state(model: string): "closed" | "open" | "half-open" {
    const until = this.openUntil.get(model);
    if (until === undefined) return "closed";
    return this.now() < until ? "open" : "half-open";
  }

  allow(model: string): boolean { return this.state(model) !== "open"; }

  success(model: string) { this.fails.delete(model); this.openUntil.delete(model); }

  failure(model: string) {
    const t = this.now();
    if (this.state(model) === "half-open") { this.openUntil.set(model, t + this.cfg.cooldownMs); return; }
    const recent = (this.fails.get(model) ?? []).filter(x => t - x < this.cfg.windowMs);
    recent.push(t);
    this.fails.set(model, recent);
    if (recent.length >= this.cfg.failures) this.openUntil.set(model, t + this.cfg.cooldownMs);
  }
}

/**
 * Tries the routed model first, then each fallback in order, skipping models whose
 * breaker is open. The response's `model` field is the model that actually answered,
 * so the ledger bills the right price. Non-retryable errors (bad request, auth) stop
 * immediately: another model would fail the same way.
 */
export class FallbackProvider implements Provider {
  constructor(private inner: Provider, private chains: Record<string, string[]>,
              public breaker = new CircuitBreaker()) {}

  async complete(model: string, req: ChatRequest): Promise<ChatResponse> {
    const order = [model, ...(this.chains[model] ?? [])];
    let last: unknown = new UpstreamError("no model available (all circuits open)", 503);
    for (const m of order) {
      if (!this.breaker.allow(m)) continue;
      try {
        const res = await this.inner.complete(m, req);
        this.breaker.success(m);
        return { ...res, model: m };
      } catch (e) {
        last = e;
        if (!retryable(e)) throw e;
        this.breaker.failure(m);
      }
    }
    throw last;
  }

  /** Streams fail over only before the first chunk arrives; after that the client
   *  already has partial text, so an error is passed through instead. */
  async stream(model: string, req: ChatRequest): Promise<{ model: string; chunks: AsyncIterable<StreamChunk> }> {
    if (!this.inner.stream) throw new UpstreamError("provider cannot stream", 501);
    const order = [model, ...(this.chains[model] ?? [])];
    let last: unknown = new UpstreamError("no model available (all circuits open)", 503);
    for (const m of order) {
      if (!this.breaker.allow(m)) continue;
      try {
        const up = await this.inner.stream(m, req);
        const it = up.chunks[Symbol.asyncIterator]();
        const first = await it.next();
        this.breaker.success(m);
        async function* rest(): AsyncIterable<StreamChunk> {
          if (!first.done) yield first.value;
          while (true) { const n = await it.next(); if (n.done) return; yield n.value; }
        }
        return { model: m, chunks: rest() };
      } catch (e) {
        last = e;
        if (!retryable(e)) throw e;
        this.breaker.failure(m);
      }
    }
    throw last;
  }
}

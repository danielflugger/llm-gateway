import { sha256, type KV, type ResponseCache } from "./cache";
import type { Decision } from "./governor";
import { cost, estimateTokens } from "./pricing";
import { route, type RouteDecision, type RouterConfig, DEFAULT_ROUTER } from "./router";
import type { CacheStatus, ChatRequest, ChatResponse, StreamChunk, Tier } from "./types";
import { apiError, validateRequest } from "./validate";

export interface Provider {
  complete(model: string, req: ChatRequest): Promise<ChatResponse>;
  /** Optional streaming; the last chunk carries usage. `model` reports who answered. */
  stream?(model: string, req: ChatRequest): Promise<{ model: string; chunks: AsyncIterable<StreamChunk> }>;
}
export interface GovernorClient {
  admit(tenant: string, estimateUsd: number): Promise<Decision>;
  settle(tenant: string, reservation: string, actualUsd: number): Promise<void>;
}
export interface LedgerRow {
  ts: number; tenant: string; tier: Tier | null; model: string; cache: CacheStatus;
  route_reasons: string; prompt_tokens: number; completion_tokens: number;
  cost_usd: number; baseline_usd: number; saved_usd: number; latency_ms: number; status: number;
}
export interface Ledger { record(row: LedgerRow): Promise<void> }

/** Per-tenant policy: e.g. an internal FAQ bot may never use the heavy model. */
export interface TenantPolicy { maxTier?: Tier; minTier?: Tier }

export interface Deps {
  provider: Provider; cache: ResponseCache; governor: GovernorClient; ledger: Ledger;
  router?: RouterConfig; now?: () => number; policy?: TenantPolicy;
  idempotency?: KV;             // stores responses by Idempotency-Key for retries
}

export interface Options { route?: string | null; idempotencyKey?: string | null }

export interface GatewayResult { status: number; body: unknown; headers: Record<string, string> }
export interface StreamResult { status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> | unknown }

const IDEMPOTENCY_TTL = 86400;

function decide(req: ChatRequest, cfg: RouterConfig, policy: TenantPolicy | undefined, override?: string | null): RouteDecision {
  const d = route(req, cfg, override);
  if (policy?.maxTier === "light" && d.tier === "heavy") return { ...d, tier: "light", model: cfg.light, reasons: [...d.reasons, "policy:max-light"] };
  if (policy?.minTier === "heavy" && d.tier === "light") return { ...d, tier: "heavy", model: cfg.heavy, reasons: [...d.reasons, "policy:min-heavy"] };
  return d;
}

/** One request through the gateway: validate -> idempotency -> route -> cache -> budget -> provider -> ledger.
 *  `baseline_usd` is what the same tokens would have cost on the heavy model with no
 *  cache, so savings are logged per request against a stated baseline. */
export async function handle(tenant: string, req: ChatRequest, deps: Deps, opts: Options | string | null = {}): Promise<GatewayResult> {
  const o: Options = typeof opts === "object" && opts !== null ? opts : { route: opts };
  const now = deps.now ?? Date.now;
  const t0 = now();
  const cfg = deps.router ?? DEFAULT_ROUTER;
  const invalid = validateRequest(req);
  if (invalid) return { status: 400, body: apiError(invalid), headers: {} };

  // Idempotency: a retried request with the same key gets the first answer, never a second charge.
  let idemKey: string | null = null;
  if (o.idempotencyKey && deps.idempotency) {
    idemKey = `idem:${tenant}:${o.idempotencyKey}`;
    const prior = await deps.idempotency.get(idemKey);
    if (prior) {
      const p = JSON.parse(prior) as { hash: string; result: GatewayResult };
      if (p.hash !== await sha256(JSON.stringify(req))) {
        return { status: 409, body: apiError("Idempotency-Key reused with a different request body", "idempotency_error"), headers: {} };
      }
      return { ...p.result, headers: { ...p.result.headers, "x-gateway-idempotent-replay": "true" } };
    }
  }

  const decision = decide(req, cfg, deps.policy, o.route);
  const inEst = estimateTokens(req.messages.map(m => m.content).join("\n"));
  const maxOut = req.max_tokens ?? 1024;
  const row = (r: Partial<LedgerRow>): LedgerRow => ({
    ts: t0, tenant, tier: decision.tier, model: decision.model, cache: "miss",
    route_reasons: decision.reasons.join(","), prompt_tokens: 0, completion_tokens: 0,
    cost_usd: 0, baseline_usd: 0, saved_usd: 0, latency_ms: now() - t0, status: 200, ...r,
  });
  const remember = async (result: GatewayResult) => {
    if (idemKey && result.status === 200) {
      await deps.idempotency!.put(idemKey, JSON.stringify({ hash: await sha256(JSON.stringify(req)), result }), IDEMPOTENCY_TTL);
    }
    return result;
  };

  // 1. cache (scoped to the routed model so a light answer never serves a heavy request)
  const hit = await deps.cache.get(tenant, decision.model, req);
  if (hit.response) {
    const u = hit.response.usage;
    const baseline = cost(cfg.heavy, u.prompt_tokens, u.completion_tokens);
    const gate = await deps.governor.admit(tenant, 0);        // hits still count toward the rate limit
    if (!gate.ok) return reject(gate, deps, row);
    await deps.governor.settle(tenant, gate.reservation, 0);
    await deps.ledger.record(row({ cache: hit.status as CacheStatus, prompt_tokens: u.prompt_tokens,
      completion_tokens: u.completion_tokens, baseline_usd: baseline, saved_usd: baseline }));
    return remember({ status: 200, body: hit.response, headers: hdr(decision, decision.model, hit.status, 0, baseline, hit.score) });
  }

  // 2. budget reservation at worst-case cost (full max_tokens on the routed model)
  const gate = await deps.governor.admit(tenant, cost(decision.model, inEst, maxOut));
  if (!gate.ok) return reject(gate, deps, row);

  // 3. provider (may fail over to another model; bill the model that answered)
  let res: ChatResponse;
  try {
    res = await deps.provider.complete(decision.model, req);
  } catch (e) {
    await deps.governor.settle(tenant, gate.reservation, 0);
    await deps.ledger.record(row({ status: 502 }));
    return { status: 502, body: apiError(`upstream error: ${(e as Error).message}`, "upstream_error"), headers: {} };
  }
  const used = res.model || decision.model;
  const u = res.usage;
  const actual = cost(used, u.prompt_tokens, u.completion_tokens);
  const baseline = cost(cfg.heavy, u.prompt_tokens, u.completion_tokens);
  await deps.governor.settle(tenant, gate.reservation, actual);
  await deps.cache.put(tenant, decision.model, req, res);
  await deps.ledger.record(row({ model: used, cache: hit.status as CacheStatus, prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens, cost_usd: actual, baseline_usd: baseline, saved_usd: baseline - actual }));
  return remember({ status: 200, body: res, headers: hdr(decision, used, hit.status, actual, baseline - actual) });
}

/** Streaming variant (`stream: true`). Emits OpenAI-style `chat.completion.chunk` SSE events.
 *  A cache hit is replayed as a single chunk. Usage, settlement, caching and the ledger row
 *  happen when the upstream stream ends; if the client disconnects, the stream is drained
 *  so the tenant is still billed for what the provider generated. */
export async function handleStream(tenant: string, req: ChatRequest, deps: Deps, opts: Options = {}): Promise<StreamResult> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const cfg = deps.router ?? DEFAULT_ROUTER;
  const invalid = validateRequest(req);
  if (invalid) return { status: 400, body: apiError(invalid), headers: {} };
  const decision = decide(req, cfg, deps.policy, opts.route);
  const row = (r: Partial<LedgerRow>): LedgerRow => ({
    ts: t0, tenant, tier: decision.tier, model: decision.model, cache: "miss",
    route_reasons: decision.reasons.join(","), prompt_tokens: 0, completion_tokens: 0,
    cost_usd: 0, baseline_usd: 0, saved_usd: 0, latency_ms: now() - t0, status: 200, ...r,
  });
  const enc = new TextEncoder();
  const sse = (obj: unknown) => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
  const chunk = (id: string, model: string, delta: Record<string, string>, finish: string | null) =>
    ({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] });
  const sseHeaders = { "content-type": "text/event-stream", "cache-control": "no-cache" };

  const hit = await deps.cache.get(tenant, decision.model, req);
  if (hit.response) {
    const gate = await deps.governor.admit(tenant, 0);
    if (!gate.ok) return reject(gate, deps, row);
    await deps.governor.settle(tenant, gate.reservation, 0);
    const u = hit.response.usage;
    const baseline = cost(cfg.heavy, u.prompt_tokens, u.completion_tokens);
    await deps.ledger.record(row({ cache: hit.status as CacheStatus, prompt_tokens: u.prompt_tokens,
      completion_tokens: u.completion_tokens, baseline_usd: baseline, saved_usd: baseline }));
    const r = hit.response;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(sse(chunk(r.id, r.model, { role: "assistant", content: r.choices[0].message.content }, null)));
        c.enqueue(sse(chunk(r.id, r.model, {}, "stop")));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    });
    return { status: 200, body, headers: { ...sseHeaders, ...hdr(decision, decision.model, hit.status, 0, baseline, hit.score) } };
  }

  if (!deps.provider.stream) {   // provider can't stream: complete, then replay as SSE
    const out = await handle(tenant, { ...req, stream: false }, deps, opts);
    if (out.status !== 200) return out;
    const r = out.body as ChatResponse;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(sse(chunk(r.id, r.model, { role: "assistant", content: r.choices[0].message.content }, null)));
        c.enqueue(sse(chunk(r.id, r.model, {}, "stop")));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    });
    return { status: 200, body, headers: { ...sseHeaders, ...out.headers } };
  }

  const inEst = estimateTokens(req.messages.map(m => m.content).join("\n"));
  const gate = await deps.governor.admit(tenant, cost(decision.model, inEst, req.max_tokens ?? 1024));
  if (!gate.ok) return reject(gate, deps, row);
  let up: { model: string; chunks: AsyncIterable<StreamChunk> };
  try {
    up = await deps.provider.stream(decision.model, req);
  } catch (e) {
    await deps.governor.settle(tenant, gate.reservation, 0);
    await deps.ledger.record(row({ status: 502 }));
    return { status: 502, body: apiError(`upstream error: ${(e as Error).message}`, "upstream_error"), headers: {} };
  }
  const id = `gw-${t0.toString(36)}`;
  let text = "", usage = { prompt_tokens: inEst, completion_tokens: 0 }, finish = "stop", clientGone = false;
  const finishUp = async () => {
    const actual = cost(up.model, usage.prompt_tokens, usage.completion_tokens);
    const baseline = cost(cfg.heavy, usage.prompt_tokens, usage.completion_tokens);
    await deps.governor.settle(tenant, gate.reservation, actual);
    const res: ChatResponse = { id, model: up.model, usage,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finish }] };
    if (!clientGone) await deps.cache.put(tenant, decision.model, req, res);
    await deps.ledger.record(row({ model: up.model, cache: hit.status as CacheStatus, prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens, cost_usd: actual, baseline_usd: baseline, saved_usd: baseline - actual }));
  };
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      const send = (b: Uint8Array) => { if (!clientGone) { try { c.enqueue(b); } catch { clientGone = true; } } };
      let first = true;
      try {
        for await (const ch of up.chunks) {
          if (ch.delta) {
            text += ch.delta;
            send(sse(chunk(id, up.model, first ? { role: "assistant", content: ch.delta } : { content: ch.delta }, null)));
            first = false;
          }
          if (ch.usage) usage = ch.usage;
          if (ch.finish_reason) finish = ch.finish_reason;
        }
        send(sse(chunk(id, up.model, {}, finish === "end_turn" ? "stop" : finish)));
        send(enc.encode("data: [DONE]\n\n"));
      } catch (e) {
        finish = "error";
        send(sse({ error: { message: `upstream error: ${(e as Error).message}`, type: "upstream_error" } }));
      } finally {
        await finishUp();
        if (!clientGone) c.close();
      }
    },
    cancel() { clientGone = true; },
  });
  return { status: 200, body, headers: { ...sseHeaders, ...hdr(decision, up.model, hit.status, NaN, NaN) } };
}

async function reject(gate: Extract<Decision, { ok: false }>, deps: Deps, row: (r: Partial<LedgerRow>) => LedgerRow): Promise<GatewayResult> {
  await deps.ledger.record(row({ status: gate.status }));
  const headers: Record<string, string> = {};
  if (gate.retryAfter) headers["retry-after"] = String(gate.retryAfter);
  const type = gate.status === 429 ? "rate_limit_error" : "budget_exceeded";
  return { status: gate.status, body: apiError(gate.reason, type), headers };
}

function hdr(d: RouteDecision, model: string, cache: string, costUsd: number, savedUsd: number, score?: number) {
  const h: Record<string, string> = {
    "x-gateway-route": d.tier, "x-gateway-model": model, "x-gateway-cache": cache,
    "x-gateway-route-reasons": d.reasons.join(",") || "none",
  };
  // Streamed responses learn their cost only at the end; it is in the ledger, not the headers.
  if (Number.isFinite(costUsd)) h["x-gateway-cost-usd"] = costUsd.toFixed(6);
  if (Number.isFinite(savedUsd)) h["x-gateway-saved-usd"] = savedUsd.toFixed(6);
  if (score !== undefined) h["x-gateway-cache-score"] = score.toFixed(3);
  if (model !== d.model) h["x-gateway-fallback-from"] = d.model;
  return h;
}

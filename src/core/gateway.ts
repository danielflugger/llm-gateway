import type { ResponseCache } from "./cache";
import type { Decision } from "./governor";
import { cost, estimateTokens } from "./pricing";
import { route, type RouterConfig, DEFAULT_ROUTER } from "./router";
import type { CacheStatus, ChatRequest, ChatResponse, Tier } from "./types";

export interface Provider { complete(model: string, req: ChatRequest): Promise<ChatResponse> }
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

export interface Deps {
  provider: Provider; cache: ResponseCache; governor: GovernorClient; ledger: Ledger;
  router?: RouterConfig; now?: () => number;
}

export interface GatewayResult { status: number; body: unknown; headers: Record<string, string> }

/** One request through the gateway: cache -> route -> budget -> provider -> ledger.
 *  ``baseline_usd`` is what the same request would have cost with no cache and
 *  every call on the heavy model, so savings are logged per request. */
export async function handle(tenant: string, req: ChatRequest, deps: Deps, routeOverride?: string | null): Promise<GatewayResult> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const cfg = deps.router ?? DEFAULT_ROUTER;
  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    return { status: 400, body: { error: "messages required" }, headers: {} };
  }
  const decision = route(req, cfg, routeOverride);
  const inEst = estimateTokens(req.messages.map(m => m.content).join("\n"));
  const maxOut = req.max_tokens ?? 1024;

  const row = (r: Partial<LedgerRow>): LedgerRow => ({
    ts: t0, tenant, tier: decision.tier, model: decision.model, cache: "miss",
    route_reasons: decision.reasons.join(","), prompt_tokens: 0, completion_tokens: 0,
    cost_usd: 0, baseline_usd: 0, saved_usd: 0, latency_ms: now() - t0, status: 200, ...r,
  });

  // 1. cache (scoped to the routed model so a light answer never serves a heavy request)
  const hit = await deps.cache.get(tenant, decision.model, req);
  if (hit.response) {
    const u = hit.response.usage;
    const baseline = cost(cfg.heavy, u.prompt_tokens, u.completion_tokens);
    const gate = await deps.governor.admit(tenant, 0);        // hits still count toward rate limit
    if (!gate.ok) return reject(gate, deps, row);
    await deps.governor.settle(tenant, gate.reservation, 0);
    await deps.ledger.record(row({ cache: hit.status as CacheStatus, prompt_tokens: u.prompt_tokens,
      completion_tokens: u.completion_tokens, baseline_usd: baseline, saved_usd: baseline }));
    return { status: 200, body: hit.response, headers: hdr(decision.tier, decision.model, hit.status, 0, baseline, hit.score) };
  }

  // 2. budget reservation at worst-case cost
  const gate = await deps.governor.admit(tenant, cost(decision.model, inEst, maxOut));
  if (!gate.ok) return reject(gate, deps, row);

  // 3. provider
  let res: ChatResponse;
  try {
    res = await deps.provider.complete(decision.model, req);
  } catch (e) {
    await deps.governor.settle(tenant, gate.reservation, 0);
    await deps.ledger.record(row({ status: 502 }));
    return { status: 502, body: { error: `upstream error: ${(e as Error).message}` }, headers: {} };
  }
  const u = res.usage;
  const actual = cost(decision.model, u.prompt_tokens, u.completion_tokens);
  const baseline = cost(cfg.heavy, u.prompt_tokens, u.completion_tokens);
  await deps.governor.settle(tenant, gate.reservation, actual);
  await deps.cache.put(tenant, decision.model, req, res);
  await deps.ledger.record(row({ cache: hit.status as CacheStatus, prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens, cost_usd: actual, baseline_usd: baseline, saved_usd: baseline - actual }));
  return { status: 200, body: res, headers: hdr(decision.tier, decision.model, hit.status, actual, baseline - actual) };
}

async function reject(gate: Extract<Decision, { ok: false }>, deps: Deps, row: (r: Partial<LedgerRow>) => LedgerRow): Promise<GatewayResult> {
  await deps.ledger.record(row({ status: gate.status }));
  const headers: Record<string, string> = {};
  if (gate.retryAfter) headers["retry-after"] = String(gate.retryAfter);
  return { status: gate.status, body: { error: gate.reason }, headers };
}

function hdr(tier: Tier, model: string, cache: string, costUsd: number, savedUsd: number, score?: number) {
  const h: Record<string, string> = {
    "x-gateway-route": tier, "x-gateway-model": model, "x-gateway-cache": cache,
    "x-gateway-cost-usd": costUsd.toFixed(6), "x-gateway-saved-usd": savedUsd.toFixed(6),
  };
  if (score !== undefined) h["x-gateway-cache-score"] = score.toFixed(3);
  return h;
}

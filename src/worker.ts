/// <reference types="@cloudflare/workers-types" />
import { DEFAULT_CACHE, ResponseCache, sha256, type Embedder, type KV, type VectorIndex } from "./core/cache";
import { handle, handleStream, type GovernorClient, type Ledger, type LedgerRow, type TenantPolicy } from "./core/gateway";
import { Governor, type GovernorConfig, type GovernorState } from "./core/governor";
import { DEFAULT_ROUTER } from "./core/router";
import { CircuitBreaker, FallbackProvider } from "./core/resilience";
import type { ChatRequest } from "./core/types";
import { apiError } from "./core/validate";
import { AnthropicProvider } from "./providers/anthropic";

export interface Env {
  CACHE: KVNamespace;
  VECTORS: VectorizeIndex;
  AI: Ai;
  LEDGER: D1Database;
  GOVERNOR: DurableObjectNamespace;
  ANTHROPIC_API_KEY: string;
  /** JSON: { "<sha256 of api key>": { "tenant": "acme", "ratePerMin": 120, "burst": 30, "monthlyBudgetUsd": 200,
   *          "maxTier": "light" (optional), "minTier": "heavy" (optional) } } */
  TENANTS: string;
  CACHE_ENTITIES?: string;      // comma-separated domain nouns for the entity guard
  CACHE_ACTIONS?: string;       // JSON: { "cancel": ["cancel","stop","end"], ... } for the action guard
  SEMANTIC_CACHE?: string;      // "on" to enable semantic matching (off by default)
  SEMANTIC_THRESHOLD?: string;
  EMBED_MODEL?: string;
}

type Tenant = { tenant: string } & GovernorConfig & TenantPolicy;

const MAX_BODY = 1_000_000;
// If a model is overloaded or down, try the next one. Breaker state lives in this
// isolate's memory: good enough to stop hammering a failing model from one location.
const FALLBACKS: Record<string, string[]> = {
  "claude-opus-5-5": ["claude-sonnet-5-5"],
  "claude-sonnet-5-5": ["claude-opus-5-5"],
  "claude-haiku-5-5": ["claude-sonnet-5-5"],
};
const breaker = new CircuitBreaker();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const key = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const tenants = JSON.parse(env.TENANTS) as Record<string, Tenant>;
    const t = key ? tenants[await sha256(key)] : undefined;
    if (!t) return json(apiError("invalid API key", "authentication_error"), 401);

    if (url.pathname === "/v1/stats" && request.method === "GET") return stats(env, t.tenant);
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") return json(apiError("not found", "not_found"), 404);
    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return json(apiError("request body too large"), 413);

    let req: ChatRequest;
    try { req = await request.json(); } catch { return json(apiError("invalid JSON"), 400); }

    const cache = new ResponseCache(kvAdapter(env.CACHE), vectorAdapter(env.VECTORS), embedder(env), {
      ...DEFAULT_CACHE,
      semantic: env.SEMANTIC_CACHE === "on",
      threshold: Number(env.SEMANTIC_THRESHOLD ?? DEFAULT_CACHE.threshold),
      entities: (env.CACHE_ENTITIES ?? "").split(",").map(s => s.trim()).filter(Boolean),
      actions: JSON.parse(env.CACHE_ACTIONS ?? "{}"),
    });
    const deps = {
      provider: new FallbackProvider(new AnthropicProvider(env.ANTHROPIC_API_KEY), FALLBACKS, breaker),
      cache,
      governor: governorClient(env, t),
      ledger: d1Ledger(env.LEDGER),
      router: DEFAULT_ROUTER,
      policy: { maxTier: t.maxTier, minTier: t.minTier },
      idempotency: kvAdapter(env.CACHE),
    };
    const opts = { route: request.headers.get("x-gateway-route"), idempotencyKey: request.headers.get("idempotency-key") };
    if (req.stream === true) {
      const out = await handleStream(t.tenant, req, deps, opts);
      if (out.body instanceof ReadableStream) return new Response(out.body, { status: out.status, headers: out.headers });
      return json(out.body, out.status, out.headers);
    }
    const out = await handle(t.tenant, req, deps, opts);
    return json(out.body, out.status, out.headers);
  },
};

// ---------------------------------------------------------------- Durable Object
export class TenantGovernor {
  constructor(private state: DurableObjectState) {}
  async fetch(request: Request): Promise<Response> {
    const body = await request.json() as { op: "admit" | "settle"; cfg: GovernorConfig; est?: number; id?: string; actual?: number };
    const saved = await this.state.storage.get<GovernorState>("s");
    const g = new Governor(body.cfg, saved);
    let result: unknown = null;
    if (body.op === "admit") result = g.admit(body.est ?? 0);
    else g.settle(body.id!, body.actual ?? 0);
    await this.state.storage.put("s", g.s);
    return Response.json(result);
  }
}

function governorClient(env: Env, t: Tenant): GovernorClient {
  const stub = env.GOVERNOR.get(env.GOVERNOR.idFromName(t.tenant));
  const cfg: GovernorConfig = { ratePerMin: t.ratePerMin, burst: t.burst, monthlyBudgetUsd: t.monthlyBudgetUsd };
  const call = (b: object) => stub.fetch("https://do/", { method: "POST", body: JSON.stringify({ cfg, ...b }) });
  return {
    admit: async (_tenant, est) => (await call({ op: "admit", est })).json(),
    settle: async (_tenant, id, actual) => { await call({ op: "settle", id, actual }); },
  };
}

// ---------------------------------------------------------------- adapters
function kvAdapter(ns: KVNamespace): KV {
  return {
    get: k => ns.get(k),
    put: (k, v, ttl) => ns.put(k, v, { expirationTtl: Math.max(60, ttl) }),
  };
}

function vectorAdapter(ix: VectorizeIndex): VectorIndex {
  return {
    async query(vector, topK, namespace) {
      const r = await ix.query(vector, { topK, namespace });
      return r.matches.map(m => ({ id: m.id, score: m.score }));
    },
    async upsert(id, vector, namespace) { await ix.upsert([{ id, values: vector, namespace }]); },
  };
}

function embedder(env: Env): Embedder {
  const model = env.EMBED_MODEL ?? "@cf/baai/bge-base-en-v1.5";
  return {
    async embed(texts) {
      const r = await env.AI.run(model as Parameters<Ai["run"]>[0], { text: texts }) as { data: number[][] };
      return r.data;
    },
  };
}

function d1Ledger(db: D1Database): Ledger {
  return {
    async record(r: LedgerRow) {
      await db.prepare(`insert into requests (ts, tenant, tier, model, cache, route_reasons, prompt_tokens,
        completion_tokens, cost_usd, baseline_usd, saved_usd, latency_ms, status) values (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(r.ts, r.tenant, r.tier, r.model, r.cache, r.route_reasons, r.prompt_tokens, r.completion_tokens,
          r.cost_usd, r.baseline_usd, r.saved_usd, r.latency_ms, r.status).run();
    },
  };
}

async function stats(env: Env, tenant: string): Promise<Response> {
  const since = Date.now() - 30 * 86400_000;
  const r = await env.LEDGER.prepare(`select count(*) requests,
      sum(case when cache in ('exact','semantic') then 1 else 0 end) cache_hits,
      sum(case when tier='light' then 1 else 0 end) light_routed,
      sum(cost_usd) cost_usd, sum(baseline_usd) baseline_usd, sum(saved_usd) saved_usd,
      sum(case when status in (402,429) then 1 else 0 end) throttled
    from requests where tenant = ? and ts >= ?`).bind(tenant, since).first();
  return json({ tenant, window_days: 30, ...r });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

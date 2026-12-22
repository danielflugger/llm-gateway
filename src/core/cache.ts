import type { ChatRequest, ChatResponse } from "./types";

export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
}
export interface VectorMatch { id: string; score: number }
export interface VectorIndex {
  query(vector: number[], topK: number, namespace: string): Promise<VectorMatch[]>;
  upsert(id: string, vector: number[], namespace: string): Promise<void>;
}
export interface Embedder { embed(texts: string[]): Promise<number[][]> }

export interface CacheConfig {
  ttlSeconds: number;
  semantic: boolean;
  threshold: number;            // cosine similarity needed for a semantic hit
  entityGuard: boolean;         // numbers/IDs and domain entities must match exactly
  entities: string[];           // tenant's domain nouns, e.g. ["order", "invoice", "subscription"]
  actions: Record<string, string[]>;  // action -> synonyms, e.g. { cancel: ["cancel", "stop", "end"] }
  maxTemperature: number;       // never cache-serve sampled (creative) requests above this
  semanticMaxChars: number;     // semantic matching only for short free-form questions
  semanticTemplated: boolean;   // allow semantic matching on multi-line/templated prompts (unsafe; for experiments)
}

export const DEFAULT_CACHE: CacheConfig = {
  ttlSeconds: 86400,
  semantic: false,             // off by default: see bench/results.md
  threshold: 0.9,
  entityGuard: true,
  entities: [],
  actions: {},
  maxTemperature: 0.3,
  semanticMaxChars: 200,
  semanticTemplated: false,
};

export async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** What must be identical for two prompts to share an answer, besides meaning. */
export function signature(text: string, entities: string[], actions: Record<string, string[]> = {}): string {
  const t = norm(text);
  const ids = (t.match(/\b[a-z]*\d[\w-]*\b/g) ?? []).sort();
  const ents = entities.filter(e => new RegExp(`\\b${e}s?\\b`).test(t)).sort();
  const acts = Object.entries(actions)
    .filter(([, syn]) => syn.some(w => new RegExp(`\\b${w}\\b`).test(t))).map(([a]) => a).sort();
  return JSON.stringify([ids, ents, acts]);
}

export interface Lookup { status: "exact" | "semantic" | "miss" | "bypass"; response?: ChatResponse; score?: number; key?: string }

interface Entry { response: ChatResponse; prompt: string; sig: string }

export class ResponseCache {
  constructor(private kv: KV, private vec: VectorIndex | null, private emb: Embedder | null,
              public cfg: CacheConfig = DEFAULT_CACHE) {}

  /** Cache scope: tenant + model + system prompt + all but the last user turn. */
  private async scope(tenant: string, model: string, req: ChatRequest) {
    const head = req.messages.slice(0, -1).map(m => `${m.role}:${norm(m.content)}`).join("|");
    return (await sha256(`${tenant}|${model}|${head}`)).slice(0, 32);
  }

  cacheable(req: ChatRequest): boolean {
    const last = req.messages[req.messages.length - 1];
    return !!last && last.role === "user" && !(req.tools && req.tools.length) &&
      (req.temperature ?? 0) <= this.cfg.maxTemperature;
  }

  async get(tenant: string, model: string, req: ChatRequest): Promise<Lookup> {
    if (!this.cacheable(req)) return { status: "bypass" };
    const scope = await this.scope(tenant, model, req);
    const last = req.messages[req.messages.length - 1].content;
    const key = `x:${scope}:${await sha256(norm(last))}`;
    const exact = await this.kv.get(key);
    if (exact) return { status: "exact", response: (JSON.parse(exact) as Entry).response, score: 1, key };
    if (!this.semanticEligible(last)) return { status: "miss", key };
    const [v] = await this.emb!.embed([last]);
    const sig = signature(last, this.cfg.entities, this.cfg.actions);
    for (const m of await this.vec!.query(v, 3, scope)) {
      if (m.score < this.cfg.threshold) break;
      const raw = await this.kv.get(`s:${m.id}`);
      if (!raw) continue;
      const e = JSON.parse(raw) as Entry;
      if (this.cfg.entityGuard && e.sig !== sig) continue;   // e.g. "order 1234" vs "order 5678"
      return { status: "semantic", response: e.response, score: m.score, key };
    }
    return { status: "miss", key };
  }

  /** Templated prompts (an instruction plus a pasted ticket, review, document...) embed
   *  close to each other whatever the payload, so they only ever get exact matches. */
  semanticEligible(text: string): boolean {
    return this.cfg.semantic && !!this.vec && !!this.emb &&
      (this.cfg.semanticTemplated || (text.length <= this.cfg.semanticMaxChars && !text.includes("\n")));
  }

  async put(tenant: string, model: string, req: ChatRequest, res: ChatResponse): Promise<void> {
    if (!this.cacheable(req)) return;
    const scope = await this.scope(tenant, model, req);
    const last = req.messages[req.messages.length - 1].content;
    const entry: Entry = { response: res, prompt: last, sig: signature(last, this.cfg.entities, this.cfg.actions) };
    const id = (await sha256(`${scope}:${norm(last)}`)).slice(0, 40);
    await this.kv.put(`x:${scope}:${await sha256(norm(last))}`, JSON.stringify(entry), this.cfg.ttlSeconds);
    if (this.semanticEligible(last)) {
      const [v] = await this.emb!.embed([last]);
      await this.kv.put(`s:${id}`, JSON.stringify(entry), this.cfg.ttlSeconds);
      await this.vec!.upsert(id, v, scope);
    }
  }
}

// ---------------------------------------------------------------- in-memory adapters
export class MemoryKV implements KV {
  m = new Map<string, string>();
  async get(k: string) { return this.m.get(k) ?? null; }
  async put(k: string, v: string) { this.m.set(k, v); }
}

export class MemoryVectorIndex implements VectorIndex {
  ns = new Map<string, { id: string; v: number[] }[]>();
  async query(vector: number[], topK: number, namespace: string) {
    const rows = this.ns.get(namespace) ?? [];
    return rows.map(r => ({ id: r.id, score: cosine(vector, r.v) }))
      .sort((a, b) => b.score - a.score).slice(0, topK);
  }
  async upsert(id: string, v: number[], namespace: string) {
    const rows = this.ns.get(namespace) ?? [];
    this.ns.set(namespace, [...rows.filter(r => r.id !== id), { id, v }]);
  }
}

export function cosine(a: number[], b: number[]): number {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return d / (Math.sqrt(na * nb) || 1);
}

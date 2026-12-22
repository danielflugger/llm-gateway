/**
 * Replays the labeled workload through the real gateway code (router, cache,
 * governor, ledger) with an in-memory KV/vector index and a fake upstream that
 * returns the workload's token counts. Embeddings come from a real sentence
 * encoder (Universal Sentence Encoder, TF.js) so semantic-cache numbers reflect
 * real embedding behavior. Writes bench/results.json and bench/results.md.
 *
 *   npx tsx bench/run.ts [n=2000]
 */
import * as fs from "node:fs";
import "@tensorflow/tfjs";
import * as use from "@tensorflow-models/universal-sentence-encoder";
import { DEFAULT_CACHE, MemoryKV, MemoryVectorIndex, ResponseCache, type CacheConfig, type Embedder } from "../src/core/cache";
import { handle, type LedgerRow, type Provider } from "../src/core/gateway";
import { Governor } from "../src/core/governor";
import { estimateTokens } from "../src/core/pricing";
import { DEFAULT_ROUTER, route, type RouterConfig } from "../src/core/router";
import type { ChatRequest, ChatResponse } from "../src/core/types";
import { ACTIONS, ENTITIES, workload, type Item } from "./workload";

const N = Number(process.argv[2] ?? 2000);
const items = workload(N);

// ---------------------------------------------------------------- embeddings (computed once)
const BASE = "https://storage.googleapis.com/tfjs-models/savedmodel/universal_sentence_encoder";
const model = await use.load({ modelUrl: `${BASE}/model.json`, vocabUrl: `${BASE}/vocab.json` });
const uniq = [...new Set(items.map(i => i.req.messages[i.req.messages.length - 1].content))];
const vecs = new Map<string, number[]>();
for (let i = 0; i < uniq.length; i += 64) {
  const batch = uniq.slice(i, i + 64);
  const arr = await (await model.embed(batch)).array();
  batch.forEach((t, j) => vecs.set(t, arr[j]));
}
const embedder: Embedder = { async embed(texts) { return texts.map(t => vecs.get(t)!); } };

// ---------------------------------------------------------------- fake upstream
const byPrompt = new Map<string, Item>();
function provider(): Provider {
  return {
    async complete(model: string, req: ChatRequest): Promise<ChatResponse> {
      const it = byPrompt.get(JSON.stringify(req.messages))!;
      return { id: "x", model, choices: [{ index: 0, message: { role: "assistant", content: it.key }, finish_reason: "end_turn" }],
        usage: { prompt_tokens: estimateTokens(req.messages.map(m => m.content).join("\n")), completion_tokens: it.outTokens } };
    },
  };
}
for (const it of items) byPrompt.set(JSON.stringify(it.req.messages), it);

type Guard = "off" | "ids+entities" | "ids+entities+actions";
interface Variant { name: string; heavy?: string; routing: boolean; cache: "none" | "exact" | "semantic"; threshold?: number; guard?: Guard; templated?: boolean }

async function run(v: Variant) {
  const rows: LedgerRow[] = [];
  const cfg: CacheConfig = { ...DEFAULT_CACHE, semantic: v.cache === "semantic", threshold: v.threshold ?? 0.8,
    entityGuard: (v.guard ?? "off") !== "off", entities: ENTITIES,
    actions: v.guard === "ids+entities+actions" ? ACTIONS : {},
    semanticTemplated: !!v.templated };
  const router: RouterConfig = { ...DEFAULT_ROUTER, heavy: v.heavy ?? DEFAULT_ROUTER.heavy };
  const cache = new ResponseCache(new MemoryKV(), new MemoryVectorIndex(), embedder, cfg);
  const noCache = { get: async () => ({ status: "bypass" as const }), put: async () => {} } as unknown as ResponseCache;
  const g = new Governor({ ratePerMin: 1e9, burst: 1e9, monthlyBudgetUsd: 1e9 });
  let falseHits = 0, hits = 0, i = 0;
  const falseExamples: string[] = [];
  for (const it of items) {
    const out = await handle("bench", it.req, {
      provider: provider(), cache: v.cache === "none" ? noCache : cache,
      governor: { admit: async (_t, e) => g.admit(e, Date.UTC(2026, 11, 1) + i * 1000), settle: async (_t, id, a) => g.settle(id, a) },
      ledger: { record: async r => { rows.push(r); } }, router,
    }, v.routing ? null : "heavy");
    i++;
    const c = out.headers["x-gateway-cache"];
    if (c === "exact" || c === "semantic") {
      hits++;
      const served = (out.body as ChatResponse).choices[0].message.content;
      if (served !== it.key) {
        falseHits++;
        if (falseExamples.length < 8) falseExamples.push(`"${it.req.messages[1].content.slice(0, 90)}" got answer for [${served.slice(0, 60)}]`);
      }
    }
  }
  const sum = (f: (r: LedgerRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const cost = sum(r => r.cost_usd), baseline = sum(r => r.baseline_usd);
  return {
    name: v.name, requests: rows.length, cost_usd: cost, baseline_usd: baseline,
    heavy_model: router.heavy, savings_pct: 1 - cost / baseline,
    hit_rate: hits / rows.length, false_hit_rate_of_hits: hits ? falseHits / hits : 0, false_hits: falseHits,
    light_share: rows.filter(r => r.tier === "light").length / rows.length,
    input_tokens_sent: sum(r => (r.cost_usd > 0 ? r.prompt_tokens : 0)),
    false_examples: falseExamples,
  };
}

// Routing quality against labels (independent of cache)
const conf = { lightOk: 0, heavyOk: 0, under: 0, over: 0 };
const misrouted: string[] = [];
for (const it of items) {
  const d = route(it.req, DEFAULT_ROUTER);
  if (it.expect === "light") d.tier === "light" ? conf.lightOk++ : (conf.over++, misrouted.push(`over: ${it.req.messages[1].content.slice(0, 80)}`));
  else d.tier === "heavy" ? conf.heavyOk++ : (conf.under++, misrouted.push(`under: ${it.req.messages[1].content.slice(0, 80)}`));
}

const base: Variant[] = [
  { name: "A. Baseline: every call on the heavy model, no cache", routing: false, cache: "none" },
  { name: "B. Routing only", routing: true, cache: "none" },
  { name: "C. Exact cache only", routing: false, cache: "exact" },
  { name: "D. Routing + exact cache", routing: true, cache: "exact" },
  { name: "E0. D + semantic cache (0.80) on every prompt, no guard", routing: true, cache: "semantic", threshold: 0.8, guard: "off", templated: true },
  { name: "E. D + semantic cache (0.80), short questions only", routing: true, cache: "semantic", threshold: 0.8, guard: "off" },
  { name: "F. E + ID/entity guard", routing: true, cache: "semantic", threshold: 0.8, guard: "ids+entities" },
  { name: "G. E + ID/entity/action guard", routing: true, cache: "semantic", threshold: 0.8, guard: "ids+entities+actions" },
  { name: "H. E + all guards at 0.90 (opt-in setting)", routing: true, cache: "semantic", threshold: 0.9, guard: "ids+entities+actions" },
];
const results = [];
for (const heavy of ["claude-opus-5-5", "claude-sonnet-5-5"]) for (const v of base) results.push(await run({ ...v, heavy }));

const sweep = [];
for (const t of [0.7, 0.8, 0.9]) {
  for (const guard of ["off", "ids+entities", "ids+entities+actions"] as const) {
    const r = await run({ name: `t=${t} guard=${guard}`, routing: true, cache: "semantic", threshold: t, guard });
    sweep.push({ threshold: t, guard, hit_rate: r.hit_rate, false_hits: r.false_hits, false_hit_rate_of_hits: r.false_hit_rate_of_hits, savings_pct: r.savings_pct });
  }
}

const fam = items.reduce((a, i) => ({ ...a, [i.family]: (a[i.family] ?? 0) + 1 }), {} as Record<string, number>);
const out = { n: items.length, families: fam, unique_prompts: uniq.length, embedding_model: "Universal Sentence Encoder (TF.js, 512-d)",
  routing: { ...conf, accuracy: (conf.lightOk + conf.heavyOk) / items.length, misrouted_examples: [...new Set(misrouted)].slice(0, 10) },
  variants: results, threshold_sweep: sweep };
fs.writeFileSync("bench/results.json", JSON.stringify(out, null, 2));

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const md = [
  `# Benchmark results`, ``,
  `${items.length} requests (${Object.entries(fam).map(([k, v]) => `${k} ${v}`).join(", ")}), ${uniq.length} unique prompts. Embeddings: ${out.embedding_model}.`, ``,
  `| Heavy model | Variant | Cost | Saved vs baseline | Cache hit rate | Wrong answers served from cache | Sent to light model |`,
  `|---|---|---|---|---|---|---|`,
  ...results.map(r => `| ${r.heavy_model} | ${r.name} | $${r.cost_usd.toFixed(2)} | ${pct(r.savings_pct)} | ${pct(r.hit_rate)} | ${r.false_hits} (${pct(r.false_hit_rate_of_hits)} of hits) | ${pct(r.light_share)} |`),
  ``, `Routing vs labels: ${pct(out.routing.accuracy)} agree; ${conf.under} hard prompts sent light (under-routed), ${conf.over} easy prompts sent heavy.`, ``,
  `## Semantic threshold sweep (routing on, heavy = Opus 5.5)`, ``, `| Threshold | Guard | Hit rate | Wrong answers served | Savings |`, `|---|---|---|---|---|`,
  ...sweep.map(s => `| ${s.threshold} | ${s.guard} | ${pct(s.hit_rate)} | ${s.false_hits} | ${pct(s.savings_pct)} |`),
].join("\n");
fs.writeFileSync("bench/results.md", md + "\n");
console.log(md);
for (const r of results) if (r.false_examples.length) console.log(`\n${r.name} wrong-answer examples:\n  ` + r.false_examples.join("\n  "));
console.log("\nmisrouted:", out.routing.misrouted_examples);

# LLM cost gateway

A drop-in, OpenAI-style `/v1/chat/completions` proxy on **Cloudflare Workers** that sits in front of Claude and cuts inference spend. It does four things, and every request carries headers that explain what it did:

- **Model routing.** Cheap, explainable signals send each request to a light model (Claude Haiku 5.5) or a heavy one (Claude Opus 5.5 or Sonnet 5.5). Signals include code, reasoning verbs, tools, prompt length and light-task hints. Callers can pin a model or send `x-gateway-route: heavy`.
- **Response caching.** An exact cache (Workers KV) is on by default. A semantic cache (Workers AI embeddings + Vectorize) exists but is **off by default**, because the benchmark below showed it adds wrong answers and almost no savings. When a route opts in, it matches short free-form questions only, at 0.90 similarity, and IDs, domain entities and actions must also match.
- **Budget caps and rate limits.** One Durable Object per tenant runs a token bucket (429 + `retry-after`) and a monthly dollar cap (402). Each request reserves its worst-case cost up front and settles the actual cost from provider usage.
- **Savings ledger.** Each request writes its cost, the heavy-model baseline cost and the difference to D1. `GET /v1/stats` returns 30-day totals per tenant.
- **Failover.** If a model is overloaded or down (408/409/429/5xx, timeouts), the request moves to the next model in its chain, and a per-model circuit breaker skips a failing model for a cooldown. Bad requests (other 4xx) are never retried elsewhere. The ledger bills the model that actually answered, and `x-gateway-fallback-from` says when it happened.
- **Streaming.** `stream: true` returns OpenAI-style `chat.completion.chunk` server-sent events. Failover can happen only before the first chunk. Usage is settled and logged when the stream ends, even if the client disconnects, and cache hits are replayed as a stream.
- **Idempotency keys.** A retried request with the same `Idempotency-Key` gets the first response back and is never charged twice. Reusing a key with a different body returns 409.
- **Validation and tenant policy.** Requests are checked (roles, content types, the last turn being from the user, `max_tokens` bounds, 1 MB body), and errors come back in the OpenAI error format. A tenant can be capped to the light model (`maxTier`) or pinned to the heavy one (`minTier`).

## Measured results

From `npm run bench` (full output in [`bench/results.md`](bench/results.md)). The benchmark replays **2,000 labeled requests** (1,128 unique prompts) through the real gateway code, with in-memory KV and vector stores, a real sentence encoder (Universal Sentence Encoder) and a fake upstream that returns token counts.

| Setup (heavy = Opus 5.5) | Modeled cost | Saved | Cache hit rate | Wrong answers served from cache |
|---|---|---|---|---|
| Baseline: every call on Opus 5.5, no cache | $10.54 | | | |
| Routing only | $6.19 | 41.2% | | 0 |
| Exact cache only | $7.40 | 29.7% | 43.6% | 0 |
| **Routing + exact cache (default)** | **$5.50** | **47.8%** | 43.6% | **0** |
| + naive semantic cache on every prompt (0.80) | $0.28 | 97.3% | 93.2% | **1,105 (59% of hits)** |
| + semantic cache, short questions only, all guards, 0.90 | $5.50 | 47.8% | 45.0% | 43 (4.8% of hits) |

With Sonnet 5.5 as the heavy model, routing + exact cache saves **47.3%** ($5.27 to $2.78).

Routing agreed with the labels on 97.1% of requests and never sent an easy prompt to the heavy model. All 58 misses were hard questions written in plain language with no code or reasoning keywords (for example "Our webhook sometimes processes the same payment twice. What should we change?"), which went to the light model.

### What the numbers say

1. **Routing and exact caching carry the savings.** Most of the spend is unique, heavy engineering requests, which no cache can serve. Support and extraction traffic is already cheap on the light model.
2. **A naive semantic cache looks like 97% savings because it is answering the wrong questions.** Templated prompts (an instruction plus a pasted ticket or review) embed almost identically whatever the payload, so one cached label gets served for every ticket. "Cancel my subscription" and "cancel my order" score higher than true paraphrases.
3. **Limiting semantic matching to short questions, adding the guards and raising the threshold to 0.90 cut wrong answers by 96%** (1,105 to 43), but savings stayed flat. So semantic caching ships off, and a tenant can turn it on for an FAQ-style route at 0.90 with the guards.

### How the numbers were produced (read before quoting them)

- The traffic is **synthetic and labeled** (`bench/workload.ts`): a store-and-subscription support assistant (FAQ with paraphrases and order numbers, long-tail product questions, ticket classification, review extraction) plus an internal engineering assistant (mostly unique requests, about 10% exact re-sends). The mix, repeat rates and response lengths are assumptions written in that file.
- Costs are **modeled**. Input tokens are estimated at about 4 characters per token, output lengths are fixed per request type, and prices are Anthropic list prices (Haiku 5.5 $0.10/$0.50, Sonnet 5.5 $2/$10, Opus 5.5 $4/$20 per million tokens). Embedding cost isn't counted.
- Live traffic is billed from the provider's reported usage, and the ledger stores real numbers. Run the gateway on real traffic before quoting a saving for a specific workload.
- The routing labels were written by the same person who wrote the router, so 97.1% is an upper bound. Answer quality on routed requests needs a live eval.

## Architecture

```
client ──► Worker (/v1/chat/completions)
             │ auth: sha256(api key) → tenant · validate · Idempotency-Key replay
             ├─► route()            light | heavy, with reasons
             ├─► ResponseCache      KV exact  ─┐  (semantic: Workers AI embed → Vectorize,
             │                                 │   opt-in, short questions, guards)
             ├─► TenantGovernor DO  token bucket + monthly $ cap (reserve → settle)
             ├─► FallbackProvider   Opus→Sonnet, Haiku→Sonnet; per-model circuit breaker
             ├─► Claude (Anthropic SDK, JSON or SSE stream)
             └─► D1 ledger          cost, baseline, saved, cache, route reasons
```

| File | What it does |
|---|---|
| `src/core/router.ts` | Scored, explainable routing; override header; pinned models |
| `src/core/cache.ts` | Exact + semantic cache, scope = tenant + model + conversation prefix, entity/action/ID signature guard |
| `src/core/governor.ts` | Token bucket and monthly budget with reservations |
| `src/core/gateway.ts` | Request pipeline (JSON and streaming), idempotency, tenant policy, per-request savings accounting |
| `src/core/resilience.ts` | Fallback chains and per-model circuit breaker (closed, open, half-open) |
| `src/core/validate.ts` | Request validation and OpenAI-style error bodies |
| `src/worker.ts` | Cloudflare bindings: KV, Vectorize, Workers AI, D1, Durable Object |
| `bench/` | Labeled workload and replay benchmark |

## Run it

```bash
npm install
npm test            # 22 tests
npm run typecheck
npm run bench       # ~15 min on 2 CPU cores; downloads the TF.js sentence encoder
```

Deploying creates Cloudflare resources. The free plan covers small volumes, but check your plan before you deploy.

```bash
wrangler kv namespace create CACHE            # put the id in wrangler.jsonc
wrangler d1 create llm-gateway-ledger         # put the id in wrangler.jsonc
wrangler d1 execute llm-gateway-ledger --file schema.sql --remote
wrangler vectorize create llm-gateway-cache --dimensions 768 --metric cosine
wrangler secret put ANTHROPIC_API_KEY
wrangler secret put TENANTS   # {"<sha256 of key>":{"tenant":"acme","ratePerMin":120,"burst":30,"monthlyBudgetUsd":200}}
wrangler deploy
```

```bash
curl https://<worker>/v1/chat/completions -H "authorization: Bearer $KEY" \
  -d '{"messages":[{"role":"user","content":"What are your support hours?"}]}' -i
# x-gateway-route: light, x-gateway-cache: miss, x-gateway-cost-usd, x-gateway-saved-usd
```

`temperature` decides whether a request may be cached at all, but it isn't forwarded, because current Claude models reject sampling parameters.

## Design notes

- **Fail over before the first byte only.** Once a client has partial text, switching models mid-answer would splice two different answers together, so a late error is passed through as an SSE error event instead.
- **Reserve, then settle.** Admission reserves the worst case (full `max_tokens` on the routed model), so concurrent requests can't overshoot the cap. Settlement replaces the reservation with the real cost from provider usage. A failed call settles at zero.
- **Breaker state is per isolate.** It lives in Worker memory, which is enough to stop one location from hammering a failing model. A global breaker would go in the tenant Durable Object.

## Next steps

- Escalation for under-routed requests: let the light model flag low confidence and retry on the heavy model, then measure the cost of the retries.
- Prompt caching on the provider side for the long shared system prompts. That is a separate lever from response caching.
- A live quality eval: sample routed requests, answer each on both models, and grade the pairs.

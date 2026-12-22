# Benchmark results

2000 requests (faq 861, extract 206, heavy 428, tricky-easy 60, classify 248, tricky-hard 58, faq-long-tail 139), 1128 unique prompts. Embeddings: Universal Sentence Encoder (TF.js, 512-d).

| Heavy model | Variant | Cost | Saved vs baseline | Cache hit rate | Wrong answers served from cache | Sent to light model |
|---|---|---|---|---|---|---|
| claude-opus-5-5 | A. Baseline: every call on the heavy model, no cache | $10.54 | 0.0% | 0.0% | 0 (0.0% of hits) | 0.0% |
| claude-opus-5-5 | B. Routing only | $6.19 | 41.2% | 0.0% | 0 (0.0% of hits) | 78.6% |
| claude-opus-5-5 | C. Exact cache only | $7.40 | 29.7% | 43.6% | 0 (0.0% of hits) | 0.0% |
| claude-opus-5-5 | D. Routing + exact cache | $5.50 | 47.8% | 43.6% | 0 (0.0% of hits) | 78.6% |
| claude-opus-5-5 | E0. D + semantic cache (0.80) on every prompt, no guard | $0.28 | 97.3% | 93.2% | 1105 (59.3% of hits) | 78.6% |
| claude-opus-5-5 | E. D + semantic cache (0.80), short questions only | $5.47 | 48.1% | 53.8% | 259 (24.1% of hits) | 78.6% |
| claude-opus-5-5 | F. E + ID/entity guard | $5.50 | 47.9% | 47.8% | 136 (14.2% of hits) | 78.6% |
| claude-opus-5-5 | G. E + ID/entity/action guard | $5.50 | 47.8% | 47.3% | 102 (10.8% of hits) | 78.6% |
| claude-opus-5-5 | H. E + all guards at 0.90 (opt-in setting) | $5.50 | 47.8% | 45.0% | 43 (4.8% of hits) | 78.6% |
| claude-sonnet-5-5 | A. Baseline: every call on the heavy model, no cache | $5.27 | 0.0% | 0.0% | 0 (0.0% of hits) | 0.0% |
| claude-sonnet-5-5 | B. Routing only | $3.15 | 40.2% | 0.0% | 0 (0.0% of hits) | 78.6% |
| claude-sonnet-5-5 | C. Exact cache only | $3.70 | 29.7% | 43.6% | 0 (0.0% of hits) | 0.0% |
| claude-sonnet-5-5 | D. Routing + exact cache | $2.78 | 47.3% | 43.6% | 0 (0.0% of hits) | 78.6% |
| claude-sonnet-5-5 | E0. D + semantic cache (0.80) on every prompt, no guard | $0.14 | 97.3% | 93.2% | 1105 (59.3% of hits) | 78.6% |
| claude-sonnet-5-5 | E. D + semantic cache (0.80), short questions only | $2.75 | 47.9% | 53.8% | 259 (24.1% of hits) | 78.6% |
| claude-sonnet-5-5 | F. E + ID/entity guard | $2.77 | 47.5% | 47.8% | 136 (14.2% of hits) | 78.6% |
| claude-sonnet-5-5 | G. E + ID/entity/action guard | $2.77 | 47.4% | 47.3% | 102 (10.8% of hits) | 78.6% |
| claude-sonnet-5-5 | H. E + all guards at 0.90 (opt-in setting) | $2.77 | 47.4% | 45.0% | 43 (4.8% of hits) | 78.6% |

Routing vs labels: 97.1% agree; 58 hard prompts sent light (under-routed), 0 easy prompts sent heavy.

## Semantic threshold sweep (routing on, heavy = Opus 5.5)

| Threshold | Guard | Hit rate | Wrong answers served | Savings |
|---|---|---|---|---|
| 0.7 | off | 55.5% | 312 | 48.1% |
| 0.7 | ids+entities | 49.1% | 155 | 47.9% |
| 0.7 | ids+entities+actions | 48.6% | 121 | 47.9% |
| 0.8 | off | 53.8% | 259 | 48.1% |
| 0.8 | ids+entities | 47.8% | 136 | 47.9% |
| 0.8 | ids+entities+actions | 47.3% | 102 | 47.8% |
| 0.9 | off | 51.0% | 174 | 48.0% |
| 0.9 | ids+entities | 45.1% | 51 | 47.8% |
| 0.9 | ids+entities+actions | 45.0% | 43 | 47.8% |

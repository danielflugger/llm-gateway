// USD per 1M tokens, Anthropic list prices (Dec 2026). Keep in config, not code, in production.
export const PRICES: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 },
};

export function cost(model: string, inTok: number, outTok: number): number {
  const p = PRICES[model];
  if (!p) throw new Error(`no price for ${model}`);
  return (inTok * p.in + outTok * p.out) / 1e6;
}

/** Rough pre-call estimate (~4 chars/token). Only used to reserve budget and in
 *  the offline benchmark; live traffic is billed from the provider's usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

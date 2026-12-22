import { estimateTokens } from "./pricing";
import type { ChatRequest, Tier } from "./types";

export interface RouterConfig {
  light: string;
  heavy: string;
  longPromptTokens: number;   // prompts longer than this lean heavy
  threshold: number;          // score >= threshold -> heavy
}

export const DEFAULT_ROUTER: RouterConfig = {
  light: "claude-haiku-5-5",
  heavy: "claude-opus-5-5",
  longPromptTokens: 3000,
  threshold: 2,
};

// Cheap, explainable signals. Every decision carries its reasons so it can be audited
// and the weights tuned against labeled traffic (see bench/).
const SIGNALS: [RegExp, number, string][] = [
  [/```|\bdef \w+\(|\bfunction \w*\(|=>|\bclass \w+|\bSELECT\b[\s\S]+\bFROM\b|Traceback|Exception:|at \w+\.\w+\(/, 2, "code"],
  [/\b(prove|derive|step[- ]by[- ]step|trade-?offs?|architect(ure)?|design (a|an|the)|refactor|debug|optimi[sz]e|root cause|strategy|plan for|threat model|migrat(e|ion) plan)\b/i, 2, "reasoning"],
  [/\b(write|implement|build|generate)\b.{0,40}\b(function|script|class|query|program|api|service|tests?|endpoint|migration)\b/i, 2, "codegen"],
  [/\b(analy[sz]e|compare|evaluate|critique|review|assess)\b/i, 1, "analysis"],
  [/\b(why does|why is|explain how|explain why)\b/i, 0.5, "explain"],
];
const LIGHT_HINTS = /\b(classify|categori[sz]e|extract|label|translate|tl;?dr|yes or no|sentiment|one word|which category|reply with only)\b/i;

export interface RouteDecision { tier: Tier; model: string; score: number; reasons: string[] }

export function route(req: ChatRequest, cfg: RouterConfig = DEFAULT_ROUTER, override?: string | null): RouteDecision {
  if (override === "light" || override === "heavy") {
    return { tier: override, model: cfg[override], score: NaN, reasons: [`override:${override}`] };
  }
  if (req.model && req.model !== "auto") {
    const tier: Tier = req.model === cfg.light ? "light" : "heavy";
    return { tier, model: req.model, score: NaN, reasons: ["pinned-model"] };
  }
  const reasons: string[] = [];
  let score = 0;
  const userText = req.messages.filter(m => m.role === "user").map(m => m.content).join("\n");
  const allText = req.messages.map(m => m.content).join("\n");
  for (const [re, w, name] of SIGNALS) if (re.test(userText)) { score += w; reasons.push(name); }
  const toks = estimateTokens(allText);
  if (toks > cfg.longPromptTokens) { score += 2; reasons.push(`long:${toks}`); }
  if (req.tools && req.tools.length) { score += 2; reasons.push("tools"); }
  if (req.messages.length > 8) { score += 1; reasons.push("long-conversation"); }
  if ((req.max_tokens ?? 0) > 2000) { score += 1; reasons.push("long-output"); }
  if (LIGHT_HINTS.test(userText)) { score -= 1.5; reasons.push("light-task"); }
  const tier: Tier = score >= cfg.threshold ? "heavy" : "light";
  return { tier, model: cfg[tier], score, reasons };
}

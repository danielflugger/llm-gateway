import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider } from "../src/providers/anthropic";

describe("AnthropicProvider request mapping", () => {
  it("moves system messages to `system`, drops temperature, maps usage", async () => {
    let sent: Record<string, unknown> = {};
    const fake = { messages: { create: async (p: Record<string, unknown>) => {
      sent = p;
      return { id: "msg_1", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 12, output_tokens: 3 } };
    } } } as unknown as Anthropic;
    const p = new AnthropicProvider("k", fake);
    const r = await p.complete("claude-haiku-5-5", { temperature: 0, max_tokens: 50, messages: [
      { role: "system", content: "Be brief." }, { role: "user", content: "Hello" }] });
    expect(sent).toEqual({ model: "claude-haiku-5-5", max_tokens: 50, system: "Be brief.", messages: [{ role: "user", content: "Hello" }] });
    expect(r.usage).toEqual({ prompt_tokens: 12, completion_tokens: 3 });
    expect(r.choices[0].message.content).toBe("hi");
  });
});

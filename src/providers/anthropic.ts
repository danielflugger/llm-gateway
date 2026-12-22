import Anthropic from "@anthropic-ai/sdk";
import type { Provider } from "../core/gateway";
import type { ChatRequest, ChatResponse } from "../core/types";

/** Claude upstream. Accepts the gateway's OpenAI-style request and returns the same shape.
 *  `temperature` is used only for the cache decision and is not forwarded: current
 *  Claude models reject sampling parameters. */
export class AnthropicProvider implements Provider {
  private client: Anthropic;
  constructor(apiKey: string) { this.client = new Anthropic({ apiKey }); }

  async complete(model: string, req: ChatRequest): Promise<ChatResponse> {
    const system = req.messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
    const messages = req.messages
      .filter(m => m.role !== "system")
      .map(m => ({ role: m.role as "user" | "assistant", content: m.content }));
    const msg = await this.client.messages.create({
      model,
      max_tokens: req.max_tokens ?? 1024,
      ...(system ? { system } : {}),
      messages,
    });
    const text = msg.content.map(b => (b.type === "text" ? b.text : "")).join("");
    return {
      id: msg.id,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: msg.stop_reason ?? "stop" }],
      usage: { prompt_tokens: msg.usage.input_tokens, completion_tokens: msg.usage.output_tokens },
    };
  }
}

import Anthropic from "@anthropic-ai/sdk";
import type { Provider } from "../core/gateway";
import type { ChatRequest, ChatResponse, StreamChunk } from "../core/types";

/** Claude upstream. Accepts the gateway's OpenAI-style request and returns the same shape.
 *  `temperature` is used only for the cache decision and is not forwarded: current
 *  Claude models reject sampling parameters. SDK errors keep their HTTP `status`, which
 *  the fallback provider uses to decide whether another model is worth trying. */
export class AnthropicProvider implements Provider {
  private client: Anthropic;
  constructor(apiKey: string, client?: Anthropic) {
    // Fail over quickly instead of letting the SDK retry the same model for minutes.
    this.client = client ?? new Anthropic({ apiKey, maxRetries: 1, timeout: 120_000 });
  }

  private params(model: string, req: ChatRequest) {
    const system = req.messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
    const messages = req.messages
      .filter(m => m.role !== "system")
      .map(m => ({ role: m.role as "user" | "assistant", content: m.content }));
    return { model, max_tokens: req.max_tokens ?? 1024, ...(system ? { system } : {}), messages };
  }

  async complete(model: string, req: ChatRequest): Promise<ChatResponse> {
    const msg = await this.client.messages.create(this.params(model, req));
    const text = msg.content.map(b => (b.type === "text" ? b.text : "")).join("");
    return {
      id: msg.id,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: msg.stop_reason ?? "stop" }],
      usage: { prompt_tokens: msg.usage.input_tokens, completion_tokens: msg.usage.output_tokens },
    };
  }

  async stream(model: string, req: ChatRequest): Promise<{ model: string; chunks: AsyncIterable<StreamChunk> }> {
    const s = this.client.messages.stream(this.params(model, req));
    async function* chunks(): AsyncIterable<StreamChunk> {
      for await (const ev of s) {
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") yield { delta: ev.delta.text };
      }
      const final = await s.finalMessage();
      yield { usage: { prompt_tokens: final.usage.input_tokens, completion_tokens: final.usage.output_tokens },
              finish_reason: final.stop_reason ?? "stop" };
    }
    return { model, chunks: chunks() };
  }
}

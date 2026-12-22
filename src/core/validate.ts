import type { ChatRequest } from "./types";

export const LIMITS = { maxMessages: 200, maxChars: 400_000, maxTokens: 64_000 };

/** OpenAI-style error body so existing client SDKs surface the message. */
export function apiError(message: string, type = "invalid_request_error", code?: string) {
  return { error: { message, type, ...(code ? { code } : {}) } };
}

/** Returns an error message, or null when the request is acceptable. */
export function validateRequest(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "body must be a JSON object";
  const r = body as Partial<ChatRequest> & Record<string, unknown>;
  if (!Array.isArray(r.messages) || r.messages.length === 0) return "messages must be a non-empty array";
  if (r.messages.length > LIMITS.maxMessages) return `at most ${LIMITS.maxMessages} messages`;
  let chars = 0;
  for (const [i, m] of r.messages.entries()) {
    if (typeof m !== "object" || m === null) return `messages[${i}] must be an object`;
    if (!["system", "user", "assistant"].includes(m.role)) return `messages[${i}].role must be system, user or assistant`;
    if (typeof m.content !== "string") return `messages[${i}].content must be a string`;
    chars += m.content.length;
  }
  if (chars > LIMITS.maxChars) return `messages exceed ${LIMITS.maxChars} characters`;
  const nonSystem = r.messages.filter(m => m.role !== "system");
  if (nonSystem.length === 0 || nonSystem[nonSystem.length - 1].role !== "user") return "the last non-system message must be from the user";
  if (r.max_tokens !== undefined && (!Number.isInteger(r.max_tokens) || r.max_tokens < 1 || r.max_tokens > LIMITS.maxTokens)) {
    return `max_tokens must be an integer from 1 to ${LIMITS.maxTokens}`;
  }
  if (r.temperature !== undefined && (typeof r.temperature !== "number" || r.temperature < 0 || r.temperature > 2)) {
    return "temperature must be a number from 0 to 2";
  }
  if (r.model !== undefined && typeof r.model !== "string") return "model must be a string";
  if (r.stream !== undefined && typeof r.stream !== "boolean") return "stream must be a boolean";
  return null;
}

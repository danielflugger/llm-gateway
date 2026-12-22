export type Role = "system" | "user" | "assistant";
export interface ChatMessage { role: Role; content: string }
export interface ChatRequest {
  model?: string;               // "auto" (default) lets the router choose
  messages: ChatMessage[];
  max_tokens?: number;
  temperature?: number;
  tools?: unknown[];
  user?: string;
}
export interface Usage { prompt_tokens: number; completion_tokens: number }
export interface ChatResponse {
  id: string;
  model: string;
  choices: { index: number; message: ChatMessage; finish_reason: string }[];
  usage: Usage;
}
export type Tier = "light" | "heavy";
export type CacheStatus = "exact" | "semantic" | "miss" | "bypass";

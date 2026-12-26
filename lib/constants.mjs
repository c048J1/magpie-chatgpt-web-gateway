// 模型清单：ChatGPT 网页版后端可用的 model slug。
// Magpie 侧展示名带前缀，实际发到上游前会剥掉。
export const DISPLAY_PREFIX = "ChatGPT Web · "
export const PROVIDER_ID = "chatgpt-web-gateway"
export const PROVIDER_NAME = "ChatGPT 网页反代"
export const DEFAULT_HOST = "127.0.0.1"
export const DEFAULT_PORT = 14327

export const MODELS = {
  "gpt-4o": {
    name: "GPT-4o（网页版）",
    limit: { context: 128000, output: 16384 },
    tool_call: true,
    modalities: { input: ["text", "image"] },
  },
  "gpt-4o-mini": {
    name: "GPT-4o mini（网页版）",
    limit: { context: 128000, output: 16384 },
    modalities: { input: ["text", "image"] },
  },
  "gpt-4": {
    name: "GPT-4（网页版，需 Plus）",
    limit: { context: 32768, output: 4096 },
  },
  o1: {
    name: "o1（网页版，需 Plus）",
    limit: { context: 128000, output: 32768 },
    reasoning: true,
  },
  o3: {
    name: "o3（网页版，需高套餐）",
    limit: { context: 128000, output: 32768 },
    reasoning: true,
  },
  "o3-mini": {
    name: "o3-mini（网页版）",
    limit: { context: 128000, output: 32768 },
    reasoning: true,
  },
  "o3-mini-high": {
    name: "o3-mini-high（网页版）",
    limit: { context: 128000, output: 32768 },
    reasoning: true,
  },
  "o1-mini": {
    name: "o1-mini（网页版）",
    limit: { context: 128000, output: 32768 },
    reasoning: true,
  },
  "gpt-5": {
    name: "GPT-5（网页版）",
    limit: { context: 128000, output: 32768 },
    reasoning: true,
  },
}

// Magpie 传给上游的模型 id 可能带 "ChatGPT Web · " 前缀
export function stripPrefix(id) {
  const s = String(id || "")
  return s.startsWith(DISPLAY_PREFIX) ? s.slice(DISPLAY_PREFIX.length) : s
}

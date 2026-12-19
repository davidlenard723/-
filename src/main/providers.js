// 支持的 API 服务商。除了 Claude 官方，也支持兼容 Anthropic 或 OpenAI 接口的第三方服务（中转、DeepSeek、通义千问等）。
// type: "anthropic" 走 Anthropic Messages 接口；"openai" 走 OpenAI Chat Completions 接口。
// official: 只有 Claude 官方才会发送拒答回退、effort 等官方专有参数，第三方服务可能不认识这些参数。

export const PROVIDERS = [
  {
    id: "anthropic",
    name: "Claude 官方",
    type: "anthropic",
    official: true,
    baseURL: "",
    defaultModel: "claude-opus-5-5",
    models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
    keyHint: "在 Claude Console（platform.claude.com）创建 API key。",
  },
  {
    id: "anthropic-compatible",
    name: "Anthropic 兼容（第三方中转）",
    type: "anthropic",
    official: false,
    baseURL: "",
    defaultModel: "claude-opus-5-5",
    models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
    keyHint: "填写中转服务商提供的接口地址和 key。接口地址一般不带 /v1，例如 https://example.com",
  },
  {
    id: "openai-compatible",
    name: "OpenAI 兼容（自定义）",
    type: "openai",
    official: false,
    baseURL: "",
    defaultModel: "",
    models: [],
    keyHint: "适用于提供 OpenAI 兼容接口的服务，接口地址一般以 /v1 结尾，例如 https://example.com/v1",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    type: "openai",
    official: false,
    baseURL: "https://api.deepseek.com",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    keyHint: "在 platform.deepseek.com 创建 API key。",
  },
  {
    id: "qwen",
    name: "通义千问（阿里云百炼）",
    type: "openai",
    official: false,
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: ["qwen-plus", "qwen-max", "qwen-turbo"],
    keyHint: "在阿里云百炼控制台创建 API key。",
  },
];

export function getProvider(id) {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0];
}

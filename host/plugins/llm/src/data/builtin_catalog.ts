/** Built-in vendor and model catalog, originally ported from the Rust host. */
export interface BuiltinVendorDef {
  id: string; name: string; providerType: string; authMode: string | null;
  baseUrl: string; notes: string; maxTokensLimit: number | null; websiteUrl: string;
}
export interface BuiltinModelDef {
  id: string; vendorId: string; label: string; model: string;
  isMultimodal: boolean; isReasoning: boolean; isEmbedding?: boolean; supportsTools: boolean;
  maxOutputTokens: number; temperature: number; contextWindow?: number; maxTokensLimit?: number;
}
export const BUILTIN_VENDORS: readonly BuiltinVendorDef[] = [
  {
    "id": "builtin-siliconflow",
    "name": "SiliconFlow",
    "providerType": "siliconflow",
    "authMode": null,
    "baseUrl": "https://api.siliconflow.cn/v1",
    "notes": "Built-in template for SiliconFlow. Please enter your API Key.",
    "maxTokensLimit": null,
    "websiteUrl": "https://cloud.siliconflow.cn/i/deadXN1B"
  },
  {
    "id": "builtin-deepseek",
    "name": "DeepSeek",
    "providerType": "deepseek",
    "authMode": null,
    "baseUrl": "https://api.deepseek.com/v1",
    "notes": "",
    "maxTokensLimit": 393216,
    "websiteUrl": "https://deepseek.com"
  },
  {
    "id": "builtin-qwen",
    "name": "Alibaba Qwen",
    "providerType": "qwen",
    "authMode": null,
    "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "notes": "Alibaba Cloud Model Studio (Bailian) API (OpenAI Chat compatible; also supports Responses and native DashScope). Recommended models: qwen3.7-max (flagship), qwen3.7-plus (default recommended / multimodal), qwen3.6-flash, qwen3.5-plus, qwen3.5-flash, qwen3-max, qwen3.5-397b-a17b, qwen3.5-122b-a10b.",
    "maxTokensLimit": null,
    "websiteUrl": "https://bailian.console.aliyun.com"
  },
  {
    "id": "builtin-zhipu",
    "name": "Zhipu AI",
    "providerType": "zhipu",
    "authMode": null,
    "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
    "notes": "Zhipu AI Open Platform. Available models: glm-5.4, glm-5.3, glm-5.3-flash, glm-5.2 (1M context, supports reasoning_effort), glm-5.1, glm-5, glm-4.7, glm-4.6, glm-4.7-flash (free).",
    "maxTokensLimit": null,
    "websiteUrl": "https://open.bigmodel.cn"
  },
  {
    "id": "builtin-doubao",
    "name": "ByteDance Doubao",
    "providerType": "doubao",
    "authMode": null,
    "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
    "notes": "Volcengine Ark LLM Platform (Responses API default for Seed 1.6+/2.x). Recommended models: doubao-seed-2-1-pro-260628 / doubao-seed-2-1-turbo-260628 (2.1 flagship, 256K context), doubao-seed-evolving (rolling ID), Seed 2.0 family, Seed 1.8 (doubao-seed-1-8-251228). Call directly by model name or ep-* endpoint.",
    "maxTokensLimit": null,
    "websiteUrl": "https://www.volcengine.com/product/doubao"
  },
  {
    "id": "builtin-minimax",
    "name": "MiniMax",
    "providerType": "minimax",
    "authMode": null,
    "baseUrl": "https://api.minimax.io/anthropic",
    "notes": "MiniMax API (Anthropic Messages default on official endpoints; Chat Completions and Responses also supported on /v1). Available models: MiniMax-M3.1-Flash, MiniMax-M3 (1M context / multimodal), MiniMax-M2.7, MiniMax-M2.5, M2.5-highspeed, M2.1.",
    "maxTokensLimit": null,
    "websiteUrl": "https://platform.minimaxi.com"
  },
  {
    "id": "builtin-moonshot",
    "name": "Moonshot AI",
    "providerType": "moonshot",
    "authMode": null,
    "baseUrl": "https://api.moonshot.cn/v1",
    "notes": "Kimi API. Available models: kimi-k3.1-pro (current flagship / 1M / multimodal), kimi-k3 (1M / multimodal / max reasoning), kimi-k2.6 (multimodal), kimi-k2.7-code (coding / thinking enabled), moonshot-v1 series. kimi-k2 series and kimi-k2.5 retired. Note: K3 does not accept K2.x thinking objects; K2.6 sampling parameters are locked.",
    "maxTokensLimit": null,
    "websiteUrl": "https://platform.moonshot.cn"
  },
  {
    "id": "builtin-openai",
    "name": "OpenAI",
    "providerType": "openai",
    "authMode": null,
    "baseUrl": "https://api.openai.com/v1",
    "notes": "Official OpenAI API. GPT-6.3 Astra supports image input, tool calling and five reasoning levels. Use the Responses API for tool workflows.",
    "maxTokensLimit": null,
    "websiteUrl": "https://platform.openai.com"
  },
  {
    "id": "builtin-openai-codex",
    "name": "Codex",
    "providerType": "openai_codex",
    "authMode": "openai_codex_oauth",
    "baseUrl": "https://chatgpt.com/backend-api/codex",
    "notes": "OpenAI Codex subscription access via ChatGPT OAuth. Sign in with ChatGPT instead of entering an API key.",
    "maxTokensLimit": null,
    "websiteUrl": "https://chatgpt.com/codex"
  },
  {
    "id": "builtin-anthropic",
    "name": "Anthropic",
    "providerType": "anthropic",
    "authMode": null,
    "baseUrl": "https://api.anthropic.com/v1",
    "notes": "Official Anthropic Claude API (Messages protocol). Available models: claude-opus-5 (flagship), claude-sonnet-5 (balanced), claude-fable-5 (always-on thinking), claude-haiku-4-5 (lightweight, latest official Haiku). Note: 5-series / 4.6+ thinking only accepts thinking:{type:\"adaptive\"} + output_config.effort and rejects non-default sampling parameters with 400; Haiku 4.5 uses manual extended thinking (budget_tokens).",
    "maxTokensLimit": null,
    "websiteUrl": "https://platform.claude.com"
  },
  {
    "id": "builtin-mistral",
    "name": "Mistral",
    "providerType": "mistral",
    "authMode": null,
    "baseUrl": "https://api.mistral.ai/v1",
    "notes": "",
    "maxTokensLimit": null,
    "websiteUrl": "https://console.mistral.ai"
  },
  {
    "id": "builtin-nvidia",
    "name": "NVIDIA",
    "providerType": "nvidia",
    "authMode": null,
    "baseUrl": "https://integrate.api.nvidia.com/v1",
    "notes": "NVIDIA NIM hosted API (OpenAI-compatible Chat Completions; fetch models via /models). Thinking/reasoning-specific parameters are not injected by default to avoid schema mismatches across NIM models.",
    "maxTokensLimit": null,
    "websiteUrl": "https://build.nvidia.com/nim"
  },
  {
    "id": "builtin-mimo",
    "name": "Xiaomi MiMo",
    "providerType": "mimo",
    "authMode": null,
    "baseUrl": "https://api.xiaomimimo.com/v1",
    "notes": "Xiaomi MiMo API. Built-in defaults prioritize MiMo V2.6-Pro, MiMo V2.6-Flash, MiMo V2.5-Pro and MiMo V2.5 (1M context, OpenAI-compatible Chat Completions; Responses and Anthropic also supported); for Token Plan, set Base URL to token-plan-*.xiaomimimo.com/v1. Supports thinking: { type } and reasoning_content output. V2.5 TTS/ASR are dedicated speech models and are excluded from the default chat list.",
    "maxTokensLimit": null,
    "websiteUrl": "https://platform.xiaomimimo.com"
  },
  {
    "id": "builtin-opencode-go",
    "name": "OpenCode Go",
    "providerType": "opencode_go",
    "authMode": null,
    "baseUrl": "https://opencode.ai/inference/go/openai/v1",
    "notes": "",
    "maxTokensLimit": null,
    "websiteUrl": "https://opencode.ai/go"
  }
];
export const BUILTIN_MODELS: readonly BuiltinModelDef[] = [
  {
    "id": "builtin-mistral-deepseek-v4-1-flash-1017",
    "vendorId": "builtin-mistral",
    "label": "DeepSeek V4.1 Flash",
    "model": "deepseek-v4-1-flash-1017",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 1,
    "contextWindow": 1048576
  },
  {
    "id": "builtin-mistral-zai-glm-5-3",
    "vendorId": "builtin-mistral",
    "label": "GLM 5.3",
    "model": "zai-glm-5-3",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 1,
    "contextWindow": 1048576
  },
  {
    "id": "builtin-mistral-zai-glm-5-3-flash",
    "vendorId": "builtin-mistral",
    "label": "GLM 5.3 Flash",
    "model": "zai-glm-5-3-flash",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 1,
    "contextWindow": 1048576
  },
  {
    "id": "builtin-mistral-embed",
    "vendorId": "builtin-mistral",
    "label": "Mistral Embed",
    "model": "mistral-embed",
    "isMultimodal": false,
    "isReasoning": false,
    "isEmbedding": true,
    "supportsTools": false,
    "maxOutputTokens": 0,
    "temperature": 0,
    "contextWindow": 8192
  },
  {
    "id": "builtin-codestral-embed",
    "vendorId": "builtin-mistral",
    "label": "Codestral Embed",
    "model": "codestral-embed",
    "isMultimodal": false,
    "isReasoning": false,
    "isEmbedding": true,
    "supportsTools": false,
    "maxOutputTokens": 0,
    "temperature": 0,
    "contextWindow": 8192
  },
  {
    "id": "builtin-deepseek-flash",
    "vendorId": "builtin-deepseek",
    "label": "DeepSeek V4.1 Flash (1214)",
    "model": "deepseek-flash",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.6
  },
  {
    "id": "builtin-deepseek-v4-flash",
    "vendorId": "builtin-deepseek",
    "label": "DeepSeek V4 Flash",
    "model": "deepseek-v4-flash",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.6
  },
  {
    "id": "builtin-deepseek-v4-pro",
    "vendorId": "builtin-deepseek",
    "label": "DeepSeek V4 Pro",
    "model": "deepseek-v4-pro",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.6
  },
  {
    "id": "builtin-deepseek-ocr",
    "vendorId": "builtin-deepseek",
    "label": "DeepSeek OCR (Official)",
    "model": "deepseek-ocr",
    "isMultimodal": true,
    "isReasoning": false,
    "supportsTools": false,
    "maxOutputTokens": 0,
    "temperature": 0
  },
  {
    "id": "builtin-deepseek-asr",
    "vendorId": "builtin-deepseek",
    "label": "DeepSeek ASR",
    "model": "deepseek-asr",
    "isMultimodal": false,
    "isReasoning": false,
    "supportsTools": false,
    "maxOutputTokens": 0,
    "temperature": 0
  },
  {
    "id": "builtin-qwen3.7-max",
    "vendorId": "builtin-qwen",
    "label": "Qwen3.7 Max (Flagship / Hybrid Thinking)",
    "model": "qwen3.7-max",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen3.7-plus",
    "vendorId": "builtin-qwen",
    "label": "Qwen3.7 Plus (Recommended Default / Multimodal)",
    "model": "qwen3.7-plus",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen3.6-flash",
    "vendorId": "builtin-qwen",
    "label": "Qwen3.6 Flash (Lightweight / Multimodal)",
    "model": "qwen3.6-flash",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 16384,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen3-max",
    "vendorId": "builtin-qwen",
    "label": "Qwen3 Max (Previous Flagship)",
    "model": "qwen3-max",
    "isMultimodal": false,
    "isReasoning": false,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen3.5-plus",
    "vendorId": "builtin-qwen",
    "label": "Qwen3.5 Plus (Multimodal / Hybrid Thinking)",
    "model": "qwen3.5-plus",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen3.5-flash",
    "vendorId": "builtin-qwen",
    "label": "Qwen3.5 Flash (Fast / Hybrid Thinking)",
    "model": "qwen3.5-flash",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen-plus",
    "vendorId": "builtin-qwen",
    "label": "Qwen Plus (Thinking Supported)",
    "model": "qwen-plus",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 32768,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwq-plus",
    "vendorId": "builtin-qwen",
    "label": "QwQ Plus (Legacy Reasoning)",
    "model": "qwq-plus",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 8192,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen3.5-397b-a17b",
    "vendorId": "builtin-qwen",
    "label": "Qwen3.5 397B A17B (Open-Source Flagship)",
    "model": "qwen3.5-397b-a17b",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-qwen3.5-122b-a10b",
    "vendorId": "builtin-qwen",
    "label": "Qwen3.5 122B A10B (Open-Source Flagship)",
    "model": "qwen3.5-122b-a10b",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-glm-5.4",
    "vendorId": "builtin-zhipu",
    "label": "GLM-5.4 (Current Flagship)",
    "model": "glm-5.4",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7,
    "contextWindow": 1000000
  },
  {
    "id": "builtin-glm-5.3",
    "vendorId": "builtin-zhipu",
    "label": "GLM-5.3 (Flagship Reasoning)",
    "model": "glm-5.3",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7,
    "contextWindow": 1000000
  },
  {
    "id": "builtin-glm-5.3-flash",
    "vendorId": "builtin-zhipu",
    "label": "GLM-5.3 Flash (Fast / Multimodal)",
    "model": "glm-5.3-flash",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7,
    "contextWindow": 1000000
  },
  {
    "id": "builtin-glm-5.2",
    "vendorId": "builtin-zhipu",
    "label": "GLM-5.2 (Previous Flagship)",
    "model": "glm-5.2",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-glm-5.1",
    "vendorId": "builtin-zhipu",
    "label": "GLM-5.1 (Coding / Long-Horizon)",
    "model": "glm-5.1",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65536,
    "temperature": 0.7
  },
  {
    "id": "builtin-glm-5",
    "vendorId": "builtin-zhipu",
    "label": "GLM-5 (Previous Flagship)",
    "model": "glm-5",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 16384,
    "temperature": 0.7
  },
  {
    "id": "builtin-glm-4.7",
    "vendorId": "builtin-zhipu",
    "label": "GLM-4.7 (Cost-Effective)",
    "model": "glm-4.7",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 16384,
    "temperature": 0.7
  },
  {
    "id": "builtin-glm-4.6",
    "vendorId": "builtin-zhipu",
    "label": "GLM-4.6 (Previous Gen)",
    "model": "glm-4.6",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 16384,
    "temperature": 0.7
  },
  {
    "id": "builtin-glm-4.7-flash",
    "vendorId": "builtin-zhipu",
    "label": "GLM-4.7 Flash (Free)",
    "model": "glm-4.7-flash",
    "isMultimodal": false,
    "isReasoning": false,
    "supportsTools": true,
    "maxOutputTokens": 8192,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-seed-2.1-pro",
    "vendorId": "builtin-doubao",
    "label": "Seed 2.1 Pro (Current Flagship)",
    "model": "doubao-seed-2-1-pro-260628",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 131072,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-seed-2.1-turbo",
    "vendorId": "builtin-doubao",
    "label": "Seed 2.1 Turbo (Low-Cost / Low-Latency)",
    "model": "doubao-seed-2-1-turbo-260628",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65535,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-seed-evolving",
    "vendorId": "builtin-doubao",
    "label": "Seed Evolving (Rolling)",
    "model": "doubao-seed-evolving",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65535,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-seed-2.0-pro",
    "vendorId": "builtin-doubao",
    "label": "Seed 2.0 Pro (All-Round Flagship)",
    "model": "doubao-seed-2-0-pro-260215",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65535,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-seed-2.0-lite",
    "vendorId": "builtin-doubao",
    "label": "Seed 2.0 Lite (Balanced)",
    "model": "doubao-seed-2-0-lite-260215",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65535,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-seed-2.0-mini",
    "vendorId": "builtin-doubao",
    "label": "Seed 2.0 Mini (Fast)",
    "model": "doubao-seed-2-0-mini-260215",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65535,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-seed-2.0-code",
    "vendorId": "builtin-doubao",
    "label": "Seed 2.0 Code (Coding)",
    "model": "doubao-seed-2-0-code-preview-260215",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65535,
    "temperature": 0.7
  },
  {
    "id": "builtin-doubao-1.8-pro",
    "vendorId": "builtin-doubao",
    "label": "Seed 1.8 (Previous Gen)",
    "model": "doubao-seed-1-8-251228",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 65535,
    "temperature": 0.7
  },
  {
    "id": "builtin-minimax-m3.1-flash",
    "vendorId": "builtin-minimax",
    "label": "MiniMax M3.1 Flash (Fast Reasoning)",
    "model": "MiniMax-M3.1-Flash",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 32768,
    "temperature": 1,
    "contextWindow": 1000000
  },
  {
    "id": "builtin-minimax-m3",
    "vendorId": "builtin-minimax",
    "label": "MiniMax M3 (Latest Flagship / Multimodal)",
    "model": "MiniMax-M3",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 16384,
    "temperature": 1
  },
  {
    "id": "builtin-minimax-m2.7",
    "vendorId": "builtin-minimax",
    "label": "MiniMax M2.7 (Cost-Effective Reasoning)",
    "model": "MiniMax-M2.7",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 32768,
    "temperature": 1
  },
  {
    "id": "builtin-minimax-m2.5",
    "vendorId": "builtin-minimax",
    "label": "MiniMax M2.5 (Best Value)",
    "model": "MiniMax-M2.5",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 16384,
    "temperature": 1
  },
  {
    "id": "builtin-minimax-m2.5-highspeed",
    "vendorId": "builtin-minimax",
    "label": "MiniMax M2.5 Highspeed (Ultra-Fast)",
    "model": "MiniMax-M2.5-highspeed",
    "isMultimodal": false,
    "isReasoning": false,
    "supportsTools": true,
    "maxOutputTokens": 8192,
    "temperature": 1
  },
  {
    "id": "builtin-minimax-m2.1",
    "vendorId": "builtin-minimax",
    "label": "MiniMax M2.1 (Previous Gen)",
    "model": "MiniMax-M2.1",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 16384,
    "temperature": 1
  },
  {
    "id": "builtin-kimi-k3.1-pro",
    "vendorId": "builtin-moonshot",
    "label": "Kimi K3.1 Pro (Current Flagship / 1M / Multimodal)",
    "model": "kimi-k3.1-pro",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 131072,
    "temperature": 1,
    "contextWindow": 1000000
  },
  {
    "id": "builtin-kimi-k3",
    "vendorId": "builtin-moonshot",
    "label": "Kimi K3 (Flagship / 1M / Multimodal)",
    "model": "kimi-k3",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 131072,
    "temperature": 1
  },
  {
    "id": "builtin-kimi-k2.6",
    "vendorId": "builtin-moonshot",
    "label": "Kimi K2.6 (Flagship / Multimodal)",
    "model": "kimi-k2.6",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 32768,
    "temperature": 1
  },
  {
    "id": "builtin-kimi-k2.7-code",
    "vendorId": "builtin-moonshot",
    "label": "Kimi K2.7 Code (Coding / Always-On Thinking)",
    "model": "kimi-k2.7-code",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 32768,
    "temperature": 1
  },
  {
    "id": "builtin-moonshot-v1-128k",
    "vendorId": "builtin-moonshot",
    "label": "Moonshot V1 (Legacy)",
    "model": "moonshot-v1-128k",
    "isMultimodal": false,
    "isReasoning": false,
    "supportsTools": true,
    "maxOutputTokens": 8192,
    "temperature": 0.7
  },
  {
    "id": "builtin-gpt-5.6",
    "vendorId": "builtin-openai",
    "label": "GPT-5.6",
    "model": "gpt-5.6",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-6.3-astra",
    "vendorId": "builtin-openai",
    "label": "GPT-6.3 Astra",
    "model": "gpt-6.3-astra",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "maxTokensLimit": 128000,
    "temperature": 1,
    "contextWindow": 1050000
  },
  {
    "id": "builtin-gpt-5.5",
    "vendorId": "builtin-openai",
    "label": "GPT-5.5 (Previous Flagship)",
    "model": "gpt-5.5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.5-pro",
    "vendorId": "builtin-openai",
    "label": "GPT-5.5 Pro (High Precision)",
    "model": "gpt-5.5-pro",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.4",
    "vendorId": "builtin-openai",
    "label": "GPT-5.4 (Balanced Workhorse)",
    "model": "gpt-5.4",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.4-pro",
    "vendorId": "builtin-openai",
    "label": "GPT-5.4 Pro (High Compute)",
    "model": "gpt-5.4-pro",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.4-mini",
    "vendorId": "builtin-openai",
    "label": "GPT-5.4 Mini (Cost-Effective)",
    "model": "gpt-5.4-mini",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.4-nano",
    "vendorId": "builtin-openai",
    "label": "GPT-5.4 Nano (Ultra-Low Cost)",
    "model": "gpt-5.4-nano",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.2",
    "vendorId": "builtin-openai",
    "label": "GPT-5.2 (Previous Flagship)",
    "model": "gpt-5.2",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.2-pro",
    "vendorId": "builtin-openai",
    "label": "GPT-5.2 Pro (Previous Gen High Precision)",
    "model": "gpt-5.2-pro",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5.1",
    "vendorId": "builtin-openai",
    "label": "GPT-5.1 (Previous Gen Coding/Agent)",
    "model": "gpt-5.1",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5",
    "vendorId": "builtin-openai",
    "label": "GPT-5 (Base Gen)",
    "model": "gpt-5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5-pro",
    "vendorId": "builtin-openai",
    "label": "GPT-5 Pro (High Precision)",
    "model": "gpt-5-pro",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5-mini",
    "vendorId": "builtin-openai",
    "label": "GPT-5 Mini (Lightweight)",
    "model": "gpt-5-mini",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-gpt-5-nano",
    "vendorId": "builtin-openai",
    "label": "GPT-5 Nano (Economy)",
    "model": "gpt-5-nano",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-o3-pro",
    "vendorId": "builtin-openai",
    "label": "o3-pro (Deep Reasoning, Retiring 2026-12)",
    "model": "o3-pro",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 100000,
    "temperature": 1
  },
  {
    "id": "builtin-o3",
    "vendorId": "builtin-openai",
    "label": "o3 (Reasoning, Retiring 2026-12)",
    "model": "o3",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 100000,
    "temperature": 1
  },
  {
    "id": "builtin-o3-mini",
    "vendorId": "builtin-openai",
    "label": "o3-mini (Light Reasoning, Retiring 2026-10)",
    "model": "o3-mini",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 100000,
    "temperature": 1
  },
  {
    "id": "builtin-o4-mini",
    "vendorId": "builtin-openai",
    "label": "o4-mini (Reasoning, Retiring 2026-10)",
    "model": "o4-mini",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 100000,
    "temperature": 1
  },
  {
    "id": "builtin-codex-gpt-5.6-sol",
    "vendorId": "builtin-openai-codex",
    "label": "GPT-5.6 Sol",
    "model": "gpt-5.6-sol",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-codex-gpt-6.3-astra",
    "vendorId": "builtin-openai-codex",
    "label": "GPT-6.3 Astra",
    "model": "gpt-6.3-astra",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "maxTokensLimit": 128000,
    "temperature": 1,
    "contextWindow": 272000
  },
  {
    "id": "builtin-codex-gpt-5.6-terra",
    "vendorId": "builtin-openai-codex",
    "label": "GPT-5.6 Terra",
    "model": "gpt-5.6-terra",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-codex-gpt-5.6-luna",
    "vendorId": "builtin-openai-codex",
    "label": "GPT-5.6 Luna",
    "model": "gpt-5.6-luna",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-codex-gpt-5.5",
    "vendorId": "builtin-openai-codex",
    "label": "GPT-5.5",
    "model": "gpt-5.5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-codex-gpt-5.4",
    "vendorId": "builtin-openai-codex",
    "label": "GPT-5.4",
    "model": "gpt-5.4",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-codex-gpt-5.4-mini",
    "vendorId": "builtin-openai-codex",
    "label": "GPT-5.4 Mini",
    "model": "gpt-5.4-mini",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-claude-opus-5",
    "vendorId": "builtin-anthropic",
    "label": "Claude Opus 5 (Flagship)",
    "model": "claude-opus-5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-claude-sonnet-5",
    "vendorId": "builtin-anthropic",
    "label": "Claude Sonnet 5 (Balanced)",
    "model": "claude-sonnet-5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-claude-fable-5",
    "vendorId": "builtin-anthropic",
    "label": "Claude Fable 5 (Always-On Thinking)",
    "model": "claude-fable-5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 128000,
    "temperature": 1
  },
  {
    "id": "builtin-claude-haiku-4-5",
    "vendorId": "builtin-anthropic",
    "label": "Claude Haiku 4.5 (Lightweight / Latest Official Haiku)",
    "model": "claude-haiku-4-5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 64000,
    "temperature": 1
  },
  {
    "id": "builtin-nvidia-nemotron-3-nano",
    "vendorId": "builtin-nvidia",
    "label": "NVIDIA Nemotron 3 Nano",
    "model": "nvidia/nemotron-3-nano-30b-a3b",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 8192,
    "temperature": 0.7
  },
  {
    "id": "builtin-nvidia-llama-3.1-405b",
    "vendorId": "builtin-nvidia",
    "label": "Llama 3.1 405B Instruct",
    "model": "meta/llama-3.1-405b-instruct",
    "isMultimodal": false,
    "isReasoning": false,
    "supportsTools": false,
    "maxOutputTokens": 8192,
    "temperature": 0.7
  },
  {
    "id": "builtin-mimo-v2.6-pro",
    "vendorId": "builtin-mimo",
    "label": "MiMo V2.6 Pro",
    "model": "mimo-v2.6-pro",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 131072,
    "temperature": 1,
    "contextWindow": 1000000
  },
  {
    "id": "builtin-mimo-v2.6-flash",
    "vendorId": "builtin-mimo",
    "label": "MiMo V2.6 Flash (Multimodal)",
    "model": "mimo-v2.6-flash",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 131072,
    "temperature": 1,
    "contextWindow": 1000000
  },
  {
    "id": "builtin-mimo-v2.5-pro",
    "vendorId": "builtin-mimo",
    "label": "MiMo V2.5 Pro",
    "model": "mimo-v2.5-pro",
    "isMultimodal": false,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 131072,
    "temperature": 1
  },
  {
    "id": "builtin-mimo-v2.5",
    "vendorId": "builtin-mimo",
    "label": "MiMo V2.5 (Multimodal)",
    "model": "mimo-v2.5",
    "isMultimodal": true,
    "isReasoning": true,
    "supportsTools": true,
    "maxOutputTokens": 131072,
    "temperature": 1
  }
];
/** src-tauri/crates/dstu-llm/src/llm_manager/opencode_go.rs */
export interface GoBuiltinModelDef {
  id: string; label: string; model: string; protocol: string;
  isMultimodal: boolean; isReasoning: boolean; maxOutputTokens: number;
}
export const OPENCODE_GO_VENDOR_ID = "builtin-opencode-go";
export const OPENCODE_GO_PROVIDER_TYPE = "opencode_go";
export const OPENCODE_GO_OPENAI_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const OPENCODE_GO_BUILTIN_MODELS: readonly GoBuiltinModelDef[] = [
  {
    "id": "builtin-opencode-go-grok-4.7",
    "label": "Grok 4.7 (Go)",
    "model": "grok-4.7",
    "protocol": "openai_responses",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-deepseek-v4.1-flash",
    "label": "DeepSeek V4.1 Flash (Go)",
    "model": "deepseek-v4.1-flash",
    "protocol": "openai_chat_completions",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-deepseek-v4-pro",
    "label": "DeepSeek V4 Pro (Go)",
    "model": "deepseek-v4-pro",
    "protocol": "openai_chat_completions",
    "isMultimodal": false,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-glm-5.3",
    "label": "GLM-5.3 (Go)",
    "model": "glm-5.3",
    "protocol": "openai_chat_completions",
    "isMultimodal": false,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-glm-5.3-flash",
    "label": "GLM-5.3-Flash (Go)",
    "model": "glm-5.3-flash",
    "protocol": "openai_chat_completions",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-kimi-k3",
    "label": "Kimi K3 (Go)",
    "model": "kimi-k3",
    "protocol": "openai_chat_completions",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-kimi-k3.1-pro",
    "label": "Kimi K3.1 Pro (Go)",
    "model": "kimi-k3.1-pro",
    "protocol": "openai_chat_completions",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-mimo-v2.6-pro",
    "label": "MiMo-V2.6-Pro (Go)",
    "model": "mimo-v2.6-pro",
    "protocol": "openai_chat_completions",
    "isMultimodal": false,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-qwen3.8-max",
    "label": "Qwen3.8 Max (Go)",
    "model": "qwen3.8-max",
    "protocol": "anthropic_messages",
    "isMultimodal": false,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-qwen3.8-flash",
    "label": "Qwen3.8 Flash (Go)",
    "model": "qwen3.8-flash",
    "protocol": "anthropic_messages",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-minimax-m3",
    "label": "MiniMax M3 (Go)",
    "model": "minimax-m3",
    "protocol": "anthropic_messages",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-claude-haiku-5-5",
    "label": "Claude Haiku 5.5 (Go)",
    "model": "claude-haiku-5-5",
    "protocol": "anthropic_messages",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-gpt-6-luna",
    "label": "GPT 6 Luna (Go)",
    "model": "gpt-6-luna",
    "protocol": "openai_responses",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  },
  {
    "id": "builtin-opencode-go-gemini-4-argon",
    "label": "Gemini 4 Argon (Go)",
    "model": "gemini-4-argon",
    "protocol": "google_generate_content",
    "isMultimodal": true,
    "isReasoning": true,
    "maxOutputTokens": 32768
  }
];

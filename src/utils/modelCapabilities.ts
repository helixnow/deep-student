// 模型能力集中管理模块
// - 负责根据模型ID和（可选）supported_features 推断能力
// - 维护已知模型/系列的启发式规则与默认参数
//
// 注意：核心能力推断已统一到 apiCapabilityEngine.ts
// 本模块作为兼容层，调用 apiCapabilityEngine 并补充 supported_features 推断

import { inferApiCapabilities, type InferredApiCapabilities } from './apiCapabilityEngine';
import { stripGatewayPrefix } from './modelIdPrefix';
import { findModelRecordById } from './modelCapabilityRegistry';

// 子适配器类型（与后端 ADAPTER_REGISTRY 保持一致）
export type ModelAdapterType = 
  | 'general'      // 通用 OpenAI 兼容
  | 'google'       // Gemini
  | 'anthropic'    // Claude
  | 'deepseek'     // DeepSeek
  | 'qwen'         // 通义千问
  | 'zhipu'        // 智谱 GLM
  | 'doubao'       // 字节豆包
  | 'moonshot'     // Kimi/Moonshot
  | 'grok'         // xAI Grok
  | 'minimax'      // MiniMax
  | 'ernie'        // 百度文心
  | 'mistral'      // Mistral
  | 'mimo';        // Xiaomi MiMo

export interface BasicModelDescriptor {
  id: string;
  supported_features?: string[];
  name?: string;
  providerScope?: string;
}

export interface InferredCapabilities {
  isMultimodal: boolean;
  isReasoning: boolean;
  isEmbedding: boolean;
  isReranker: boolean;
  modelAdapter: ModelAdapterType;
  supportsReasoning: boolean;
  supportsTools: boolean;
}

export interface ModelDefaultParams {
  maxOutputTokens?: number;
  enableThinking?: boolean;
  thinkingBudget?: number;
  includeThoughts?: boolean;
  reasoningEffort?: string;
  verbosity?: string;
  temperature?: number;
  minP?: number;
  topK?: number;
}

export interface ModelDefaultParameterOptions {
  providerScope?: string;
  providerType?: string;
}

const toLower = (s: string) => s.toLowerCase();

const featureHas = (features: string[] | undefined, ...candidates: string[]) => {
  if (!features || features.length === 0) return false;
  const lowered = features.map(toLower);
  return lowered.some((f) => candidates.some((c) => f === c || f.includes(c)));
};

/**
 * 根据模型 ID 推断子适配器类型
 * 
 * 匹配顺序很重要：更具体的模式应该在更通用的模式之前
 */
const isNvidiaProvider = (options?: ModelDefaultParameterOptions | { providerScope?: string }): boolean => {
  const providerScope = options?.providerScope?.toLowerCase();
  const providerType = 'providerType' in (options ?? {}) ? (options as ModelDefaultParameterOptions).providerType?.toLowerCase() : undefined;
  return providerScope === 'nvidia' || providerType === 'nvidia';
};

function detectAdapterById(lowerId: string, providerScope?: string): ModelAdapterType {
  if (providerScope?.toLowerCase() === 'nvidia') return 'general';
  if (providerScope?.toLowerCase() === 'mimo') return 'mimo';

  // Xiaomi MiMo 系列
  if (lowerId.includes('mimo-v')) return 'mimo';

  // DeepSeek 系列
  if (lowerId.includes('deepseek')) return 'deepseek';
  
  // Qwen 系列（通义千问）
  if (lowerId.includes('qwen') || lowerId.includes('qwq')) return 'qwen';
  
  // GLM 系列（智谱）- 注意要在 gemini 之前检查
  if (lowerId.includes('glm') || lowerId.includes('chatglm') || lowerId.includes('zhipu')) return 'zhipu';
  
  // Gemini 系列
  if (lowerId.includes('gemini')) return 'google';
  
  // Claude 系列
  if (lowerId.includes('claude') || lowerId.includes('anthropic')) return 'anthropic';
  
  // 豆包系列（doubao 开头的所有模型，包括 doubao-seed 系列）
  if (lowerId.includes('doubao')) return 'doubao';
  
  // Kimi/Moonshot 系列
  if (lowerId.includes('kimi') || lowerId.includes('moonshot')) return 'moonshot';
  
  // Grok 系列
  if (lowerId.includes('grok')) return 'grok';
  
  // MiniMax 系列
  if (lowerId.includes('minimax') || lowerId.includes('abab')) return 'minimax';
  
  // ERNIE 系列（百度文心）
  if (lowerId.includes('ernie') || lowerId.includes('baidu')) return 'ernie';
  
  // Mistral 系列
  if (lowerId.includes('mistral') || lowerId.includes('codestral') || lowerId.includes('magistral') || lowerId.includes('devstral')) return 'mistral';
  
  // 默认使用通用适配器
  return 'general';
}

/**
 * 推断模型能力
 *
 * 统一调用 apiCapabilityEngine.ts 的能力推断，并补充 supported_features 推断。
 * 这样可以避免两个文件维护重复的模式匹配规则。
 */
export function inferCapabilities(modelLike: BasicModelDescriptor | string): InferredCapabilities {
  const modelId = typeof modelLike === 'string' ? modelLike : (modelLike?.id ?? '');
  const modelName = typeof modelLike === 'string' ? undefined : modelLike?.name;
  const providerScope = typeof modelLike === 'string' ? undefined : modelLike?.providerScope;
  const supportedFeatures = (typeof modelLike === 'string' ? undefined : modelLike?.supported_features) ?? [];
  const lowerId = toLower(modelId);

  // 调用统一的 apiCapabilityEngine 进行能力推断
  const apiCaps: InferredApiCapabilities = inferApiCapabilities({ id: modelId, name: modelName, providerScope });

  // 从 supported_features 补充推断（SiliconFlow API 返回的特性列表）
  const featureIsMultimodal = featureHas(supportedFeatures, 'multimodal', 'vision', 'vl', 'image');
  const featureIsReasoning = featureHas(supportedFeatures, 'reasoning', 'thinking', 'chain-of-thought', 'cot', 'reasoning-content');
  const featureIsEmbedding = featureHas(supportedFeatures, 'embedding');
  const featureIsReranker = featureHas(supportedFeatures, 'reranker');
  const featureSupportsTools = featureHas(supportedFeatures, 'tools', 'tool', 'function', 'function_call', 'tool_calls');

  // 合并：apiCapabilityEngine 的推断 OR supported_features 的声明
  const isMultimodal = apiCaps.vision || featureIsMultimodal;
  const isReasoning = apiCaps.reasoning || apiCaps.supportsThinkingTokens || apiCaps.supportsHybridReasoning || featureIsReasoning;
  const isEmbedding = apiCaps.embedding || featureIsEmbedding;
  const isReranker = apiCaps.rerank || featureIsReranker;
  const supportsTools = apiCaps.functionCalling || featureSupportsTools;
  const supportsReasoning = isReasoning || apiCaps.supportsReasoningEffort;

  const modelAdapter = detectAdapterById(lowerId, providerScope);

  return {
    isMultimodal,
    isReasoning,
    isEmbedding,
    isReranker,
    modelAdapter,
    supportsReasoning,
    supportsTools,
  };
}

const isDeepSeekV4Id = (lowerId: string): boolean => lowerId.includes('deepseek-v4') || lowerId.includes('deepseek-flash');
const isDeepSeekLegacyAlias = (lowerId: string): boolean => lowerId === 'deepseek-chat' || lowerId === 'deepseek-reasoner';
const isMimoProvider = (options?: ModelDefaultParameterOptions): boolean => {
  const providerScope = options?.providerScope?.toLowerCase();
  const providerType = options?.providerType?.toLowerCase();
  return providerScope === 'mimo' || providerType === 'mimo';
};

// 统一默认参数
export function getModelDefaultParameters(modelId: string, options: ModelDefaultParameterOptions = {}): ModelDefaultParams {
  const map: Record<string, ModelDefaultParams> = {
    'gpt-6.3-astra': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'medium',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'gpt-5.5': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'medium',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'gpt-5.5-pro': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'high',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'gpt-5.4': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'medium',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'gpt-5.4-pro': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'high',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'gpt-5.4-mini': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'medium',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'gpt-5.4-nano': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'low',
      verbosity: 'low',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'gpt-5-pro': {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'high',
      verbosity: 'medium',
      maxOutputTokens: 128_000,
      temperature: 1.0,
    },
    'pro/qwen/qwen2.5-vl-7b-instruct': { maxOutputTokens: 4096 },
    'qwen/qwq-32b': { enableThinking: true, thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen/qwq-32b-preview': { enableThinking: true, thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    // 2B 内置 Qwen 商业模型默认：开思考 + medium 档 4096 budget
    // 对应 builtin_vendors.rs 里的 qwen3.7-max / qwen3.7-plus / qwen3.6-flash /
    // qwen3-max / qwen3.5-plus / qwen3.5-flash / qwen-plus / qwq-plus /
    // qwen3.5-397b-a17b / qwen3.5-122b-a10b
    'qwen3.7-max': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen3.7-plus': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen3.6-flash': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen3-max': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen3.5-plus': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen3.5-flash': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen-plus': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen-turbo': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen-flash': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwq-plus': { enableThinking: true, thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen3.5-397b-a17b': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'qwen3.5-122b-a10b': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    // qwen3.8 系列：对齐后端 reasoning-level-registry qwen-3.8（default xhigh；
    // 官方 effort 与 thinking_budget 互斥，故不带 budget）。max 仍可由用户手选。
    'qwen3.8-max': { enableThinking: true, reasoningEffort: 'xhigh', includeThoughts: true, temperature: 0.7 },
    'qwen3.8-plus': { enableThinking: true, reasoningEffort: 'xhigh', includeThoughts: true, temperature: 0.7 },
    'qwen3.8-flash': { enableThinking: true, reasoningEffort: 'xhigh', includeThoughts: true, temperature: 0.7 },
    'deepseek-ai/deepseek-v3.1': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 8192, includeThoughts: true, temperature: 0.6 },
    'deepseek-ai/deepseek-v3': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 8192, includeThoughts: true, temperature: 0.6 },
    'deepseek-ai/deepseek-v3.2-exp': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 8192, includeThoughts: true, temperature: 0.6 },
    'deepseek-ai/deepseek-v3.2': { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 8192, includeThoughts: true, temperature: 0.6 },
    // Doubao Seed 2.0 系列
    'doubao-seed-2-0-pro-260215': { enableThinking: true, thinkingBudget: 16384, includeThoughts: true, temperature: 0.7 },
    'doubao-seed-2-0-lite-260215': { enableThinking: true, thinkingBudget: 8192, includeThoughts: true, temperature: 0.7 },
    'doubao-seed-2-0-mini-260215': { enableThinking: true, thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 },
    'doubao-seed-2-0-code-preview-260215': { enableThinking: true, thinkingBudget: 16384, includeThoughts: true, temperature: 0.7 },
    // GLM-5
    'glm-5': { enableThinking: true, thinkingBudget: 8192, includeThoughts: true, temperature: 0.7 },
    'glm-4.7': { enableThinking: true, thinkingBudget: 8192, includeThoughts: true, temperature: 0.7 },
  };
  // 网关前缀 ID（如 embed-gateway_qwen3.8-max）的 map/startsWith 全部锚定在
  // 型号名上；对「完整 ID + 剥离前缀 ID」两个候选各试一遍。
  const lower = toLower(modelId);
  const strippedLower = toLower(stripGatewayPrefix(modelId));
  const candidates = strippedLower && strippedLower !== lower ? [lower, strippedLower] : [lower];
  const anyCandidate = (predicate: (candidate: string) => boolean): boolean => candidates.some(predicate);
  if (isNvidiaProvider(options)) {
    if (anyCandidate(c => c.includes('nemotron'))) {
      return { maxOutputTokens: 8192, temperature: 0.7 };
    }
    return {};
  }
  if (isMimoProvider(options) || anyCandidate(c => c.includes('mimo-v'))) {
    if (anyCandidate(c => c.includes('tts'))) {
      return { maxOutputTokens: 8192, temperature: 0.6 };
    }
    if (candidates.some(c => c === 'mimo-v2.5-pro' || c === 'mimo-v2-pro')) {
      return { enableThinking: true, includeThoughts: true, maxOutputTokens: 131_072, temperature: 1.0 };
    }
    if (candidates.some(c => c === 'mimo-v2.5' || c === 'mimo-v2-omni')) {
      return { enableThinking: true, includeThoughts: true, maxOutputTokens: 32_768, temperature: 1.0 };
    }
    if (candidates.some(c => c === 'mimo-v2-flash' || c === 'mimo-v2.5-flash')) {
      return { enableThinking: false, includeThoughts: false, maxOutputTokens: 65_536, temperature: 0.3 };
    }
    return { enableThinking: true, includeThoughts: true, temperature: 1.0 };
  }
  for (const candidate of candidates) {
    if (map[candidate]) return map[candidate];
  }

  if (anyCandidate(isDeepSeekV4Id)) {
    // 官方 DeepSeek V4：新模型配置默认 64K；会话显式输出预算优先，max 档不强行抬高；
    // SiliconFlow 等第三方托管维持 32K 保守值，避免超出托管上限。
    const providerScope = options?.providerScope?.toLowerCase();
    const providerType = options?.providerType?.toLowerCase();
    const isOfficialDeepseek = providerScope === 'deepseek' || providerType === 'deepseek';
    return {
      enableThinking: true,
      includeThoughts: true,
      reasoningEffort: 'high',
      maxOutputTokens: isOfficialDeepseek ? 65_536 : 32_768,
      temperature: 0.6,
    };
  }

  if (anyCandidate(isDeepSeekLegacyAlias)) {
    if (candidates.some(c => c === 'deepseek-chat')) {
      return { enableThinking: false, includeThoughts: false, maxOutputTokens: 32_768, temperature: 0.6 };
    }
    return { enableThinking: true, includeThoughts: true, reasoningEffort: 'high', maxOutputTokens: 32_768, temperature: 0.6 };
  }

  if (anyCandidate(c => c.includes('deepseek-v3.2') || c.includes('deepseek-v3.1'))) {
    return { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 8192, includeThoughts: true, temperature: 0.6 };
  }
  if (anyCandidate(c => c.includes('qwq'))) return { enableThinking: true, thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 };
  // 2B Qwen 混合思考模型 fallback（不在显式表里的 qwen3.x 商业家族成员）
  // 与 2A 的 isQwenHybridThinkingModelId 保持一致：排除 coder / thinking / instruct / preview
  if (
    anyCandidate(
      c =>
        (c.startsWith('qwen3') ||
          c.startsWith('qwen-plus') ||
          c.startsWith('qwen-turbo') ||
          c.startsWith('qwen-flash')) &&
        !c.includes('coder') &&
        !c.includes('thinking') &&
        !c.includes('instruct') &&
        !c.includes('preview'),
    )
  ) {
    return { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 4096, includeThoughts: true, temperature: 0.7 };
  }
  if (anyCandidate(c => c.includes('deepseek'))) return { enableThinking: true, reasoningEffort: 'medium', thinkingBudget: 8192, includeThoughts: true, temperature: 0.6 };
  if (anyCandidate(c => c.includes('doubao-seed-2'))) return { enableThinking: true, thinkingBudget: 16384, includeThoughts: true, temperature: 0.7 };
  if (anyCandidate(c => c.includes('doubao-seed-1'))) return { enableThinking: true, thinkingBudget: 8192, includeThoughts: true, temperature: 0.7 };
  if (anyCandidate(c => (c.includes('glm-5') || c.includes('glm-4.7')) && !c.includes('-flash'))) return { enableThinking: true, thinkingBudget: 8192, includeThoughts: true, temperature: 0.7 };
  if (anyCandidate(c => c.includes('minimax-m2'))) return { temperature: 1.0 };
  return {};
}

// 提供商/机型特定调整：例如 DeepSeek-V3.1 开启工具时关闭思维模式
export function applyProviderSpecificAdjustments(input: {
  modelId: string;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
}): Partial<ModelDefaultParams> {
  const lower = toLower(input.modelId);
  const isDeepseekV31 = lower === 'deepseek-ai/deepseek-v3.1' || lower === 'pro/deepseek-ai/deepseek-v3.1';
  if (input.supportsTools && isDeepseekV31) {
    return { thinkingBudget: undefined, enableThinking: false, includeThoughts: false };
  }
  return {};
}



// ========== 上下文窗口推断与输入预算 ==========

const DEFAULT_FALLBACK_CONTEXT_WINDOW = 100_000;
const MAX_CONTEXT_WINDOW_CAP = 2_000_000;
const MIN_CONTEXT_WINDOW_CAP = 8_192;
const MIN_OUTPUT_RESERVE = 1_024;
const MIN_INPUT_BUDGET = 2_048;
const DEFAULT_CONTEXT_HEADROOM_RATIO = 0.08;
const DEFAULT_CONTEXT_HEADROOM_TOKENS = 1_024;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 基于模型标识推断上下文窗口。
 *
 * 统一委托给 apiCapabilityEngine.inferApiCapabilities()（注册表 + CONTEXT_WINDOW_RULES），
 * 避免维护两套正则。仅当推断引擎未命中（contextWindowSource === 'default'）时，
 * 才根据 maxOutputTokens 启发式推导。
 *
 * 注意：这是推断默认值；用户可在 ApiConfig.contextWindow 或 Chat V2 高级面板中手动覆盖。
 */
export function inferModelContextWindow(
  modelLike: BasicModelDescriptor | string | null | undefined,
  maxOutputTokens?: number
): number {
  const modelId = typeof modelLike === 'string' ? modelLike : (modelLike?.id ?? '');
  const modelName = typeof modelLike === 'string' ? '' : (modelLike?.name ?? '');
  const providerScope = typeof modelLike === 'string' ? undefined : modelLike?.providerScope;

  // 统一调用 apiCapabilityEngine 推断
  const caps: InferredApiCapabilities = inferApiCapabilities({ id: modelId, name: modelName, providerScope });

  // 注册表/规则命中即直通生效——包括 ≤100K 的小上下文（如 qwen3.5-32b=32768、
  // glm-4.5v=64000）。不能用数值大小判断是否命中：那会把注册表确认的小窗口
  // 误判为未命中，再被下方启发式抬到 ≥100K，长对话超出真实窗口后必然 400。
  if (caps.contextWindowSource !== 'default') {
    return caps.contextWindow;
  }

  // 推断引擎未命中（返回默认 100K，即 DEFAULT_FALLBACK_CONTEXT_WINDOW）时，
  // 尝试根据 maxOutputTokens 启发式推导
  if (typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) {
    return clampNumber(
      Math.max(DEFAULT_FALLBACK_CONTEXT_WINDOW, Math.floor(maxOutputTokens * 4)),
      MIN_CONTEXT_WINDOW_CAP,
      MAX_CONTEXT_WINDOW_CAP
    );
  }

  return caps.contextWindow; // DEFAULT_FALLBACK_CONTEXT_WINDOW (100_000)
}

export interface InputContextBudgetOptions {
  /** 用户手动覆盖的输入预算（若存在，优先返回） */
  userContextLimit?: number;
  /** 模型上限（总上下文窗口） */
  contextWindow?: number;
  /** 当前回合预留输出上限（maxTokens） */
  maxOutputTokens?: number;
  /** 安全余量比例（默认 8%） */
  headroomRatio?: number;
  /** 最小安全余量（默认 1024） */
  minHeadroomTokens?: number;
}

/**
 * 由“总上下文窗口 + 输出预留”推导“输入预算（max_input_tokens_override）”。
 */
export function deriveInputContextBudget(options: InputContextBudgetOptions): number {
  const {
    userContextLimit,
    contextWindow,
    maxOutputTokens,
    headroomRatio = DEFAULT_CONTEXT_HEADROOM_RATIO,
    minHeadroomTokens = DEFAULT_CONTEXT_HEADROOM_TOKENS,
  } = options;

  if (typeof userContextLimit === 'number' && Number.isFinite(userContextLimit) && userContextLimit > 0) {
    return Math.max(MIN_INPUT_BUDGET, Math.floor(userContextLimit));
  }

  const normalizedContextWindow = clampNumber(
    Math.floor(contextWindow ?? DEFAULT_FALLBACK_CONTEXT_WINDOW),
    MIN_CONTEXT_WINDOW_CAP,
    MAX_CONTEXT_WINDOW_CAP
  );
  const outputReserve = Math.max(MIN_OUTPUT_RESERVE, Math.floor(maxOutputTokens ?? 0));
  const headroom = Math.max(minHeadroomTokens, Math.floor(normalizedContextWindow * headroomRatio));

  const computed = normalizedContextWindow - outputReserve - headroom;
  const hardUpperBound = Math.max(MIN_INPUT_BUDGET, normalizedContextWindow - outputReserve);

  return clampNumber(computed, MIN_INPUT_BUDGET, hardUpperBound);
}

export function inferInputContextBudget(input: {
  modelLike: BasicModelDescriptor | string | null | undefined;
  userContextLimit?: number;
  maxOutputTokens?: number;
  /** 来自 ApiConfig.contextWindow 的用户配置值（优先于推断） */
  configContextWindow?: number;
}): number {
  // 优先使用 ApiConfig 中存储的 contextWindow（用户可编辑的配置值）
  const contextWindow =
    typeof input.configContextWindow === 'number' && input.configContextWindow > 0
      ? input.configContextWindow
      : inferModelContextWindow(input.modelLike, input.maxOutputTokens);
  const budget = deriveInputContextBudget({
    userContextLimit: input.userContextLimit,
    contextWindow,
    maxOutputTokens: input.maxOutputTokens,
  });
  const model = typeof input.modelLike === 'string' ? { id: input.modelLike } : input.modelLike;
  const limit = model && findModelRecordById(model.id, { providerScope: model.providerScope })?.capabilities.max_input_tokens;
  return Math.min(budget, limit ?? Infinity);
}

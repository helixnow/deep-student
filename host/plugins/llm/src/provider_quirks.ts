/** Centralized provider/model dialect decisions (provider_quirks.rs). */
import {
  DEFAULT_PROVIDER_QUIRKS, getProviderSpec, isMimoHost, type ProviderQuirkSpec,
} from '../../llm-providers/portable.ts';
import type { ApiConfig } from '../api.ts';
import { isMistralChatDialectConfig } from './adapters/mistral.ts';
import { baseUrlHost } from './protocol.ts';
import { findReasoningLevelProfile } from './reasoning_level_map.ts';
import { getPassbackPolicy, type ReasoningPassbackPolicy } from './reasoning_policy.ts';

export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

export interface RuntimeReasoningOverride {
  force_enabled: boolean;
  disabled_effort: string | null;
}

export interface ProviderQuirks {
  max_tokens_field: MaxTokensField;
  preserve_existing_max_tokens: boolean;
  legacy_max_tokens_field: MaxTokensField;
  sampling_params_allowed: boolean;
  strip_tool_choice_on_tool_result: boolean;
  force_json_response_format: boolean;
  reasoning_passback: ReasoningPassbackPolicy;
  runtime_reasoning: RuntimeReasoningOverride;
}

export interface EndpointQuirks {
  use_mimo_test_payload: boolean;
}

const FORCED_REASONING_MODEL_PATTERNS = ['codex', 'gpt-oss', '-pro'] as const;
const OPENAI_O_FAMILIES = ['o1', 'o3', 'o4'] as const;
const MODERN_GPT5_NONE_PATTERN = /gpt-5\.[1-9]\d*(?:$|[^0-9])/;
const INITIAL_GPT5_VARIANTS = ['gpt-5-mini', 'gpt-5-nano'] as const;
const GPT6_SLUG_PATTERN = /^gpt-6\b/i;

const MIMO_QUIRKS: ProviderQuirkSpec = getProviderSpec('mimo')?.quirks ?? DEFAULT_PROVIDER_QUIRKS;
const MISTRAL_QUIRKS: ProviderQuirkSpec = getProviderSpec('mistral')?.quirks ?? DEFAULT_PROVIDER_QUIRKS;
const QWEN_QUIRKS: ProviderQuirkSpec = getProviderSpec('qwen')?.quirks ?? DEFAULT_PROVIDER_QUIRKS;

function isGpt6Model(model: string): boolean {
  const slug = model.split('/').at(-1) ?? model;
  return GPT6_SLUG_PATTERN.test(slug) && !slug.includes('gpt-6-chat');
}

function providerFieldMatches(value: string | null | undefined, expected: string): boolean {
  return value !== null && value !== undefined && value.trim().toLowerCase() === expected;
}

function modelMatchesFamily(model: string, family: string): boolean {
  return model === family
    || model.startsWith(`${family}-`)
    || model.endsWith(`/${family}`)
    || model.includes(`/${family}-`);
}

export function isMimoEndpoint(model: string, baseUrl: string): boolean {
  return model.trim().toLowerCase().startsWith('mimo-v')
    || isMimoHost(baseUrlHost(baseUrl));
}

export function isMimoConfig(
  config: Pick<ApiConfig, 'providerScope' | 'providerType' | 'modelAdapter' | 'model' | 'baseUrl'>,
  effectiveBaseUrl = config.baseUrl,
): boolean {
  return providerFieldMatches(config.providerScope, 'mimo')
    || providerFieldMatches(config.providerType, 'mimo')
    || providerFieldMatches(config.modelAdapter, 'mimo')
    || isMimoEndpoint(config.model, effectiveBaseUrl);
}

function runtimeReasoningOverride(config: ApiConfig): RuntimeReasoningOverride {
  const providerType = config.providerType ?? '';
  const providerScope = config.providerScope ?? '';
  const protocol = config.apiProtocol ?? '';
  const model = config.model.toLowerCase();

  const hasExplicitOpenaiProtocol =
    protocol === 'openai_chat_completions' || protocol === 'openai_responses';
  const isCodex = providerType.toLowerCase() === 'openai_codex'
    || providerScope.toLowerCase() === 'openai_codex';
  const isOpenaiOFamily = OPENAI_O_FAMILIES.some((family) => modelMatchesFamily(model, family));
  const isGpt6 = isGpt6Model(model);
  const isOpenaiReasoningModel = (model.includes('gpt-5') && !model.includes('gpt-5-chat'))
    || isGpt6
    || model.includes('codex')
    || model.includes('gpt-oss')
    || isOpenaiOFamily;

  const isOpenaiProtocol = hasExplicitOpenaiProtocol
    || (protocol === '' && (isCodex || isOpenaiReasoningModel));
  const forcedGpt6 = isGpt6 && findReasoningLevelProfile(config)?.canDisable === false;
  const modernGptSupportsNone = (MODERN_GPT5_NONE_PATTERN.test(model) || isGpt6)
    && !model.includes('-pro')
    && !model.includes('codex')
    && !model.includes('-chat')
    && !forcedGpt6;
  const initialGpt5 = (model === 'gpt-5'
    || model.endsWith('/gpt-5')
    || INITIAL_GPT5_VARIANTS.some((variant) => model.includes(variant)))
    && !model.includes('gpt-5.');
  const forcedByPattern = FORCED_REASONING_MODEL_PATTERNS.some((pattern) => model.includes(pattern));
  const forcedOpenaiReasoning = (isCodex || isOpenaiReasoningModel)
    && (isCodex || forcedGpt6 || forcedByPattern || initialGpt5 || isOpenaiOFamily);

  return {
    force_enabled: isOpenaiProtocol && forcedOpenaiReasoning,
    disabled_effort: isOpenaiProtocol && modernGptSupportsNone ? 'none' : null,
  };
}

function resolvePrimaryQuirkSpec(config: ApiConfig): ProviderQuirkSpec {
  if (isMimoConfig(config)) return MIMO_QUIRKS;
  if (isMistralChatDialectConfig(config, config.baseUrl)) return MISTRAL_QUIRKS;
  return DEFAULT_PROVIDER_QUIRKS;
}

export function resolveQuirks(config: ApiConfig): ProviderQuirks {
  const spec = resolvePrimaryQuirkSpec(config);
  const isQwen = providerFieldMatches(config.providerType, 'qwen')
    || providerFieldMatches(config.modelAdapter, 'qwen');

  const maxTokensField: MaxTokensField = spec.maxTokensField === 'auto'
    ? (config.isReasoning ? 'max_completion_tokens' : 'max_tokens')
    : spec.maxTokensField;

  return {
    max_tokens_field: maxTokensField,
    preserve_existing_max_tokens: config.isReasoning && spec.preserveExistingMaxTokensOnReasoning,
    legacy_max_tokens_field: spec.legacyMaxTokensField,
    sampling_params_allowed: !config.isReasoning || spec.samplingParamPolicy === 'always',
    strip_tool_choice_on_tool_result: isQwen && QWEN_QUIRKS.stripToolChoiceOnToolResult,
    force_json_response_format: config.model.startsWith('gpt-'),
    reasoning_passback: getPassbackPolicy(config),
    runtime_reasoning: runtimeReasoningOverride(config),
  };
}

export function resolveEndpointQuirks(model: string, baseUrl: string): EndpointQuirks {
  return {
    use_mimo_test_payload: Boolean(MIMO_QUIRKS.useMimoTestPayload) && isMimoEndpoint(model, baseUrl),
  };
}

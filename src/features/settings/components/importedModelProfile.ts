import type { ModelProfile, VendorConfig } from '@/types';
import { generateId } from '@/utils/common';
import { inferCapabilities, getModelDefaultParameters, applyProviderSpecificAdjustments } from '@/utils/modelCapabilities';
import { inferApiCapabilities } from '@/utils/apiCapabilityEngine';
import type { VendorModelAddPayload } from './vendorModelService';

export function importedModelProfile(
  vendor: VendorConfig,
  { modelId, label, contextWindow, maxOutputTokens }: VendorModelAddPayload,
): ModelProfile {
  const trimmedLabel = (label ?? '').trim() || modelId;
  const caps = inferCapabilities({ id: modelId, providerScope: vendor.providerType, name: trimmedLabel });
  const extCaps = inferApiCapabilities({ id: modelId, name: trimmedLabel, providerScope: vendor.providerType });
  const defaults = getModelDefaultParameters(modelId, { providerScope: vendor.providerType });
  const isNvidiaProvider = vendor.providerType?.toLowerCase() === 'nvidia';

  const effectiveSupportsReasoning =
    caps.supportsReasoning ||
    extCaps.reasoning ||
    extCaps.supportsReasoningEffort ||
    extCaps.supportsThinkingTokens ||
    extCaps.supportsHybridReasoning;

  const enableThinkingDefault = effectiveSupportsReasoning && !isNvidiaProvider
    ? defaults.enableThinking ?? (extCaps.supportsThinkingTokens || extCaps.supportsHybridReasoning || caps.isReasoning)
    : false;

  // 「选 Google 类型获取模型 404」修复：google 与 gemini 均按 Gemini 原生适配器处理
  const vendorProviderTypeLower = vendor.providerType?.toLowerCase();
  const isGoogleVendor = vendorProviderTypeLower === 'gemini' || vendorProviderTypeLower === 'google';
  const modelAdapter = isGoogleVendor ? 'google' : caps.modelAdapter;
  const geminiApiVersion = isGoogleVendor ? 'v1beta' : undefined;

  const profile: ModelProfile = {
    id: `vm_${generateId()}`,
    vendorId: vendor.id,
    label: trimmedLabel,
    model: modelId,
    modelAdapter,
    isMultimodal: caps.isMultimodal,
    isReasoning: effectiveSupportsReasoning,
    isEmbedding: caps.isEmbedding,
    isReranker: caps.isReranker,
    supportsTools: caps.supportsTools,
    supportsReasoning: effectiveSupportsReasoning,
    status: 'enabled',
    enabled: true,
    // 优先采用供应商返回的上限，其次采用模型默认值或注册表上限。
    maxOutputTokens: maxOutputTokens ?? defaults.maxOutputTokens ?? extCaps.maxOutputTokens ?? 8192,
    temperature: defaults.temperature ?? 0.7,
    thinkingEnabled: enableThinkingDefault,
    includeThoughts: effectiveSupportsReasoning && !isNvidiaProvider ? (defaults.includeThoughts ?? extCaps.supportsThinkingTokens) : false,
    enableThinking: enableThinkingDefault,
    thinkingBudget: effectiveSupportsReasoning && !isNvidiaProvider ? defaults.thinkingBudget : undefined,
    reasoningEffort: effectiveSupportsReasoning ? defaults.reasoningEffort : undefined,
    minP: defaults.minP,
    topK: defaults.topK,
    contextWindow: contextWindow ?? extCaps.contextWindow,
    geminiApiVersion,
    isBuiltin: false,
  };

  // 供应商特定调整
  const adjustments = applyProviderSpecificAdjustments({
    modelId,
    supportsTools: caps.supportsTools,
    supportsReasoning: caps.supportsReasoning,
  });
  if (adjustments.enableThinking !== undefined) {
    profile.enableThinking = adjustments.enableThinking;
    profile.thinkingEnabled = adjustments.enableThinking;
  }
  if (adjustments.includeThoughts !== undefined) profile.includeThoughts = adjustments.includeThoughts;
  if (adjustments.thinkingBudget !== undefined) profile.thinkingBudget = adjustments.thinkingBudget;

  return profile;
}

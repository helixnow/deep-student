import type { ApiProtocol, ModelProfile, VendorConfig } from '@/types';
import type { ModelBatchPatch } from './VendorSettingsContext';
import { getAllowedApiProtocolsForModelAdapter } from './modelConverters';

export const imageConflicts = ['isReasoning', 'isEmbedding', 'isReranker', 'supportsTools'] as const;

// Match the runtime's mandatory model-ID inference only. Display names and
// optional capability suggestions do not force an image generation route.
export function conflictsWithImageModel(profile: ModelProfile, patch: ModelBatchPatch): boolean {
  if (profile.isBuiltin || profile.isReadOnly) return false;
  if (patch.isImageGeneration !== false && !imageConflicts.some(key => patch[key])) return false;
  const model = profile.model.toLowerCase();
  return ['gpt-image', 'dall-e', 'imagen', 'flux'].some(part => model.includes(part));
}

export function allowedBulkProtocols(
  vendor: VendorConfig,
  profiles: readonly ModelProfile[],
  adapter?: string,
): ApiProtocol[] {
  let common: ApiProtocol[] | undefined;
  for (const profile of profiles) {
    const allowed = getAllowedApiProtocolsForModelAdapter(adapter ?? profile.modelAdapter, {
      providerType: vendor.providerType,
      baseUrl: vendor.baseUrl,
      supportsOpenAIResponses: vendor.supportsOpenAIResponses,
      model: profile.model,
    });
    common = common ? common.filter(protocol => allowed.includes(protocol)) : allowed;
  }
  return common ?? [];
}

/** Apply only explicit edits and their dependent fields. Identity means no write is needed. */
export function applyModelBatchPatch(profile: ModelProfile, patch: ModelBatchPatch): ModelProfile {
  if (profile.isBuiltin || profile.isReadOnly || conflictsWithImageModel(profile, patch)) return profile;
  const next = { ...profile, ...patch };
  if (patch.isImageGeneration) {
    for (const key of imageConflicts) next[key] = false;
  } else if (imageConflicts.some(key => patch[key])) {
    next.isImageGeneration = false;
  }
  if (patch.isReasoning !== undefined || patch.isImageGeneration) {
    next.supportsReasoning = next.isReasoning;
    if (!next.isReasoning) {
      next.enableThinking = false;
      next.thinkingEnabled = false;
      next.includeThoughts = false;
      next.thinkingBudget = undefined;
      next.reasoningEffort = undefined;
      next.reasoningSplit = false;
    }
  }
  const keys = Object.keys(next) as Array<keyof ModelProfile>;
  const changed = keys.some(key => {
    if (key === 'supportsReasoning') return (next[key] ?? next.isReasoning) !== (profile[key] ?? profile.isReasoning);
    return next[key] !== profile[key] && !(next[key] === false && profile[key] === undefined);
  });
  return changed ? next : profile;
}

export const parameterRanges = {
  temperature: [0, 2],
  maxOutputTokens: [1, 128000],
  maxTokensLimit: [1, 1000000],
  contextWindow: [1024, 2000000],
} as const;
export type ModelParameter = keyof typeof parameterRanges;
export const modelParameters = Object.keys(parameterRanges) as ModelParameter[];

export function parseBulkParameters(values: Partial<Record<ModelParameter, string>>) {
  const patch: ModelBatchPatch = {};
  const invalid: ModelParameter[] = [];
  for (const key of modelParameters) {
    const text = values[key]?.trim();
    if (!text) continue;
    const pattern = key === 'temperature' ? /^(?:\d+(?:\.\d*)?|\.\d+)$/ : /^\d+$/;
    const [min, max] = parameterRanges[key];
    const value = Number(text);
    if (!pattern.test(text) || value < min || value > max) invalid.push(key);
    else patch[key] = value;
  }
  return { patch, invalid };
}

import { invoke } from '@tauri-apps/api/core';
import type { ApiConfig, ModelAssignments } from '@/types';
import { inferApiCapabilities } from '@/utils/apiCapabilityEngine';
import { isChatGenerationModel } from '@/utils/chatModelEligibility';
import { isVoiceInputAssignableApi } from '@/voice-input/modelSelection';
import { supportsKnowledgeModelCapability } from './knowledgeModelCapabilities';

// 让同一窗口的连续操作顺序读取上一次提交结果。独立窗口的合并由宿主处理。
let assignmentWrites = Promise.resolve();

export function runAssignmentWrite<T>(write: () => Promise<T>): Promise<T> {
  const request = assignmentWrites.then(write);
  assignmentWrites = request.then(() => undefined, () => undefined);
  return request;
}

export async function readAssignments(fallback?: ModelAssignments): Promise<ModelAssignments> {
  if (fallback && (typeof window === 'undefined' || !window.__TAURI_INTERNALS__)) return fallback;
  const current = await invoke<ModelAssignments>('get_model_assignments');
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    throw new Error('Invalid model assignments');
  }
  return current;
}

export function isImageGenerationApi(api: ApiConfig) {
  if (api.isEmbedding || api.isReranker) return false;
  if (api.isImageGeneration === true) return true;
  return inferApiCapabilities({
    id: api.model, name: api.name, providerScope: api.providerScope ?? api.providerType,
  }).imageModel;
}

// 选择器打开后模型也可能被停用、移除或改为其他用途。保存时使用同一组能力判断。
export function acceptsAssignedModel(field: keyof ModelAssignments, api: ApiConfig) {
  if (!api.enabled) return false;
  switch (field) {
    case 'voice_input_asr_model_config_id': return isVoiceInputAssignableApi(api);
    case 'image_generation_model_config_id': return isImageGenerationApi(api);
    case 'reranker_model_config_id': return supportsKnowledgeModelCapability(api, 'text_reranker');
    case 'vl_reranker_model_config_id': return supportsKnowledgeModelCapability(api, 'vl_reranker');
    default: return isChatGenerationModel(api);
  }
}

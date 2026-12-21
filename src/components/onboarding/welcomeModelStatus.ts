import { invoke } from '@tauri-apps/api/core';
import type { ApiConfig } from '@/types';
import { isAvailableChatModel } from '@/utils/chatModelEligibility';

/** Only retain the label and the history hint, never the configuration payload. */
export async function readWelcomeModelStatus() {
  const configs = await invoke<ApiConfig[]>('get_api_configurations');
  if (!Array.isArray(configs)) throw new Error('Invalid model list');

  const chat = configs.find((c) => c.id?.trim() && c.enabled && isAvailableChatModel(c));
  return {
    chatLabel: chat ? chat.name?.trim() || chat.model.trim() : null,
    // 已停用的自有配置仍可用于识别老用户。
    hasConfiguration: configs.some((c) => c.enabled || (!c.isBuiltin && c.apiKey?.trim())),
  };
}

import { invoke } from '@tauri-apps/api/core';
import { getSetting } from '@/utils/settingsApi';
import { isTauriRuntime } from '@/utils/shared';

// Both voice settings are read-modify-write records. A failed host read must
// not fall back to an empty local cache and subsequently replace the record.
export function readVoiceSetting(key: string): Promise<string | null> {
  return isTauriRuntime ? invoke<string | null>('get_setting', { key }) : getSetting(key);
}

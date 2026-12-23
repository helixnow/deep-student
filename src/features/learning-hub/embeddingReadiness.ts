import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';

export * from '@/hooks/useEmbeddingReadiness';

/** 直达「设置 › 模型 › 嵌入维度管理」 */
export function openEmbeddingSettings(): void {
  setPendingSettingsRoute({ tab: 'models' });
  dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
  dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'models' });
}

import { beforeEach, describe, expect, it } from 'vitest';
import {
  hasDirtySettings,
  registerSettingsDirtyChecker,
  useSettingsShellStore,
} from '../settingsShellStore';

describe('settingsShellStore dirty tab guard', () => {
  beforeEach(() => {
    useSettingsShellStore.setState({
      activeTab: 'app',
      pendingTabChange: null,
    });
  });

  it('switches immediately when no dirty checker returns true', () => {
    const unregister = registerSettingsDirtyChecker('test-clean', () => false);
    try {
      expect(hasDirtySettings()).toBe(false);
      const changed = useSettingsShellStore.getState().requestTabChange('data');
      expect(changed).toBe(true);
      expect(useSettingsShellStore.getState().activeTab).toBe('data');
      expect(useSettingsShellStore.getState().pendingTabChange).toBeNull();
    } finally {
      unregister();
    }
  });

  it('holds pendingTabChange when a dirty checker returns true, and supports cancel or confirm', () => {
    const unregister = registerSettingsDirtyChecker('test-dirty', () => true);
    try {
      expect(hasDirtySettings()).toBe(true);
      const changed = useSettingsShellStore.getState().requestTabChange('apis');
      expect(changed).toBe(false);
      expect(useSettingsShellStore.getState().activeTab).toBe('app');
      expect(useSettingsShellStore.getState().pendingTabChange).toBe('apis');

      useSettingsShellStore.getState().cancelPendingTabChange();
      expect(useSettingsShellStore.getState().activeTab).toBe('app');
      expect(useSettingsShellStore.getState().pendingTabChange).toBeNull();

      useSettingsShellStore.getState().requestTabChange('apis');
      useSettingsShellStore.getState().confirmPendingTabChange();
      expect(useSettingsShellStore.getState().activeTab).toBe('apis');
      expect(useSettingsShellStore.getState().pendingTabChange).toBeNull();
    } finally {
      unregister();
    }
  });
});

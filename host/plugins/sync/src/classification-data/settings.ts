/** Daily sync must not grant trust, enable code or change a device's transfer
 * choices. Explicit pairing handles its own reviewed options separately. */
export const SYNCABLE_SETTING_KEYS = new Set([
  'skill.ui.favorites', 'skill.ui.bundles', 'shortcuts.custom', 'pdf.settings',
  'theme_custom_color', 'translation.promptTemplates.v1', 'pomodoro.settings',
]);
export const isSyncableSettingKey = (key: string): boolean => SYNCABLE_SETTING_KEYS.has(key);

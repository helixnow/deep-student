/**
 * Formats OCR engine names for display in both the engine priority list and the test panel.
 * Localizes built-in system OCR labels returned in Chinese by the host while keeping any
 * trailing backend suffix (e.g. "(macOS Vision)") intact.
 */
export function formatOcrEngineDisplayName(
  engineType: string,
  name: string,
  t: (key: string, options?: { defaultValue?: string }) => string,
): string {
  if (engineType === 'system_ocr' && /[\u4e00-\u9fff]/.test(name)) {
    const suffix = name.match(/\s*\([^)]+\)\s*$/)?.[0] ?? '';
    return `${t('settings:ocr.system_engine_name', { defaultValue: 'System OCR' })}${suffix}`;
  }
  return name;
}

import type { CallerTypeSummary } from '@/api/llmUsageApi';

type Caller = Pick<CallerTypeSummary, 'callerType' | 'customLabel'> & { displayName?: string };

export function callerName({ callerType, customLabel, displayName }: Caller, t: (key: string) => string): string {
  if (customLabel) return customLabel;
  const key = `callerTypes.${callerType}`;
  const translated = t(key);
  if (translated && translated !== key && translated !== `llm_usage:${key}` && translated !== callerType) {
    return translated;
  }
  if (displayName === '文本嵌入') return t('callerTypes.embedding');
  if (displayName === '其他') return t('callerTypes.other');
  return displayName || callerType;
}

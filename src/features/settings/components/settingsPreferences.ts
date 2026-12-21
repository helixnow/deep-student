import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { saveSettings } from '@/utils/settingsApi';
import type { SystemConfig } from './types';

// 同一份字段清单用于桌面 IPC 和浏览器存储。供应商、模型分配和 MCP 单独保存。
const preferenceFields = [
  ['auto_save', 'autoSave', true],
  ['theme', 'theme', 'light'],
  ['theme_palette', 'themePalette', 'default'],
  ['web_search.engine', 'webSearchEngine', ''],
  ['web_search.timeout_ms', 'webSearchTimeoutMs', 15000],
  ['web_search.api_key.google_cse', 'webSearchGoogleKey', ''],
  ['web_search.google_cse.cx', 'webSearchGoogleCx', ''],
  ['web_search.google_cse.endpoint', 'webSearchGoogleEndpoint', ''],
  ['web_search.api_key.serpapi', 'webSearchSerpApiKey', ''],
  ['web_search.api_key.tavily', 'webSearchTavilyKey', ''],
  ['web_search.api_key.brave', 'webSearchBraveKey', ''],
  ['web_search.searxng.endpoint', 'webSearchSearxngEndpoint', ''],
  ['web_search.searxng.api_key', 'webSearchSearxngKey', ''],
  ['web_search.api_key.zhipu', 'webSearchZhipuKey', ''],
  ['web_search.api_key.bocha', 'webSearchBochaKey', ''],
  ['web_search.api_key.deepseek', 'webSearchDeepseekKey', ''],
  ['web_search.deepseek.need_content', 'webSearchDeepseekNeedContent', false],
  ['web_search.site_whitelist', 'webSearchWhitelist', ''],
  ['web_search.site_blacklist', 'webSearchBlacklist', ''],
  ['web_search.inject.snippet_max_chars', 'webSearchInjectSnippetMax', 180],
  ['web_search.inject.total_max_chars', 'webSearchInjectTotalMax', 1900],
] as const;

export function preferenceBatch(config: SystemConfig, changedKeys?: ReadonlySet<string>) {
  const values: Record<string, string> = {};
  const browserValues: Record<string, string | boolean | number> = {};
  for (const [key, field, fallback] of preferenceFields) {
    if (changedKeys && !changedKeys.has(key)) continue;
    const value = config[field] ?? fallback;
    values[key] = String(value);
    browserValues[field] = value;
  }
  return { values, browserValues, save: () => saveSettings(values) };
}

type Preferences = Record<string, string>;
type Save = (silent?: boolean, changedKeys?: ReadonlySet<string>) => Promise<void>;

function changedPreferences(values: Preferences, saved: Preferences) {
  return Object.keys(values).filter(key => saved[key] !== values[key]);
}

/** 自动保存和退出复用同一个提交。只有写成功的快照才成为下次比较的基线。 */
export function useSettingsPreferenceSave(config: SystemConfig | undefined, handleSave: Save) {
  const saved = useRef<Preferences | null>(null);
  const current = useRef<{ values: Preferences; save: Save } | null>(null);
  const pending = useRef<Promise<boolean> | null>(null);
  const [status, setStatus] = useState<'idle' | 'saving' | 'failed'>('idle');

  useLayoutEffect(() => {
    if (!config) {
      current.current = null;
      saved.current = null;
      return;
    }
    const { values } = preferenceBatch(config);
    current.current = { values, save: handleSave };
    saved.current ??= values;
  }, [config, handleSave]);

  const needsSave = useCallback(() => {
    if (pending.current) return true;
    return !!(current.current && saved.current &&
      changedPreferences(current.current.values, saved.current).length);
  }, []);

  const flush = useCallback(async () => {
    // 已在写入时先等原请求。再比较最新输入，包括写入期间改回原值的情形。
    if (pending.current && !await pending.current) return false;
    if (pending.current) return pending.current;
    const snapshot = current.current;
    const baseline = saved.current;
    if (!snapshot || !baseline) return true;
    const changes = changedPreferences(snapshot.values, baseline);
    if (!changes.length) {
      setStatus('idle');
      return true;
    }
    setStatus('saving');
    pending.current = snapshot.save(true, new Set(changes)).then(() => {
      saved.current = snapshot.values;
      setStatus('idle');
      return true;
    }, () => {
      setStatus('failed');
      return false;
    }).finally(() => { pending.current = null; });
    return pending.current;
  }, []);

  return { needsSave, flush, status };
}

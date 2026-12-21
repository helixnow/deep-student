import { useMemo, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { isMobilePlatform, isWebUiShell } from '@/utils/platform';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { revealSettingsSection } from './settingsSearchReveal';
import type { SettingsSearchIndexItem, SettingsSidebarNavItem } from './useSettingsNavigation';

export type SettingsSearchHit = SettingsSearchIndexItem & { expandSpecializedModels?: boolean };

/** 保留旧索引里的搜索别名，定位用当前页面真正渲染的标题。 */
export function useSettingsSearch(index: SettingsSearchIndexItem[], items: SettingsSidebarNavItem[], query: string) {
  const { t } = useTranslation(['settings']);
  const { isSmallScreen } = useBreakpoint();
  const available = useMemo(() => {
    const mobile = isMobilePlatform();
    const web = isWebUiShell();
    const labels = new Map([
      [`appearance:${t('settings:appearance.font.title')}`, t('settings:font.title')],
      [`models:${t('settings:api.model2_title')}`, t('settings:cards.model2_title')],
      [`models:${t('settings:api.embedding_title')}`, t('settings:dimension_management.title')],
      [`models:${t('settings:api.reranker_title')}`, t('settings:cards.reranker_title')],
      [`voice-input:${t('settings:voice_input.shortcut_title')}`, t('settings:voice_input.hotkey')],
      [`mcp:${t('settings:mcp.server')}`, t('settings:mcp_server_list.server_list')],
    ]);
    // 这些旧的独立控件已被全局字体、固定侧栏等取代。
    const hidden = new Set([
      `appearance:${t('settings:appearance.font.heading_label')}`,
      `appearance:${t('settings:appearance.font.body_label')}`,
      `appearance:${t('settings:appearance.sidebar.position')}`,
    ]);
    if (mobile || web) hidden.add(`appearance:${t('settings:appearance.sidebar.title')}`);
    if (mobile || (web && isSmallScreen)) hidden.add(`voice-input:${t('settings:voice_input.shortcut_title')}`);
    const hits: SettingsSearchHit[] = [];
    for (const item of index) {
      const key = `${item.tab}:${item.label}`;
      if (hidden.has(key)) continue;
      const label = labels.get(key);
      if (!label) {
        hits.push(item);
        continue;
      }
      hits.push({
        ...item, label, keywords: [...item.keywords, item.label],
        expandSpecializedModels: item.tab === 'models' && label === t('settings:cards.reranker_title'),
      });
    }
    if (index.some((item) => item.tab === 'models' && item.label === t('settings:api.model2_title'))) {
      const specialized = (label: string, keywords: string[]): SettingsSearchHit => ({
        tab: 'models', label, keywords, expandSpecializedModels: true,
      });
      hits.push(
        { tab: 'models', label: t('settings:api_config.chat_title_model_label'), keywords: ['chat title', '标题模型'] },
        { tab: 'models', label: t('settings:cards.qbank_ai_grading_model_title'), keywords: ['grading', 'AI批改'] },
        specialized(t('settings:cards.qbank_ai_generation_model_title'), ['question generation', 'AI出题']),
        specialized(t('settings:cards.translation_model_title'), ['translation model', '翻译模型']),
        specialized(t('settings:cards.translation_display_mode_title'), ['translation display', '翻译显示']),
        specialized(t('settings:cards.voice_input_asr_title'), ['voice model', 'ASR', '语音模型']),
        specialized(t('settings:cards.image_generation_model_title'), ['image generation', '生图模型']),
        specialized(t('settings:api_config.memory_decision_model_label'), ['memory decision', '记忆决策']),
        specialized(t('settings:api_config.compaction_model_label'), ['compaction', '压缩模型']),
        specialized(t('settings:cards.vl_reranker_title'), ['vl reranker', '图文检索']),
      );
    }
    return hits;
  }, [index, isSmallScreen, t]);
  return useMemo(() => searchSettings(available, items, query), [available, items, query]);
}

function normalize(text: string) {
  return text.normalize('NFKC').trim().toLowerCase();
}

/** 桌面与分区列表使用同一匹配顺序。关键词可以分散在标题和别名中，如「OCR识别」。 */
function searchSettings(
  index: SettingsSearchHit[],
  items: SettingsSidebarNavItem[],
  query: string,
): SettingsSearchHit[] {
  const phrase = normalize(query);
  if (!phrase) return [];
  const terms = phrase.replace(/(\p{Script=Han})([a-z0-9])/gu, '$1 $2')
    .replace(/([a-z0-9])(\p{Script=Han})/gu, '$1 $2').split(/\s+/);
  const visibleTabs = new Map(items.map((item) => [item.value, normalize(item.label)]));
  const matches: Array<{ item: SettingsSearchHit; rank: number }> = [];
  for (const item of index) {
    const section = visibleTabs.get(item.tab);
    if (section === undefined) continue;
    const label = normalize(item.label);
    const keywords = item.keywords.map(normalize);
    const fields = [label, ...keywords];
    if (!terms.some((term) => fields.some((text) => text.includes(term)))) continue;
    if (!terms.every((term) => section.includes(term) || fields.some((text) => text.includes(term)))) continue;
    // 同一个 WebDAV / 备份别名同时挂在总览和子页时，Enter 要优先到可操作的子页。
    const rank = label === phrase ? 0 : keywords.includes(phrase) ? 1 : label.includes(phrase) ? 2 : 3;
    matches.push({ item, rank: rank * 2 + Number(label === section) });
  }
  return matches.sort((a, b) => a.rank - b.rank || Number(!!b.item.subTab) - Number(!!a.item.subTab))
    .map(({ item }) => item);
}

// 部分输入法在首次 input 前就发送未标记的 Enter，届时 DOM 值仍等于旧查询。
export function useSettingsSearchKeys() {
  const composing = useRef(false);
  const endComposition = () => { composing.current = false; };
  return {
    startComposition: () => { composing.current = true; },
    endComposition,
    ignore: (event: KeyboardEvent) => composing.current || event.defaultPrevented || isComposingKeyEvent(event)
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey,
  };
}

export function revealSettingsResult(item: SettingsSearchHit) {
  if (item.tab === 'data-governance' && item.subTab) {
    useSettingsShellStore.getState().requestDataGovernanceTab(item.subTab);
  }
  if (item.expandSpecializedModels) revealSettingsSection(item.label, { expandSpecializedModels: true });
  else revealSettingsSection(item.label);
}

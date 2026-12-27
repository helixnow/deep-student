import { selectionAnchor } from '@/dstu/selectionAnchor';
import { resourceStoreApi } from '@/features/chat/resources';
import type { ContextRef } from '@/features/chat/resources/types';
import type { SelectionRefData } from '@/shared/selection/selectionRefData';
import { t } from '@/utils/i18n';
import { SELECTION_TYPE_ID } from './definitions/selection';

/**
 * 选区文本上限：防止整文档框选把巨型快照塞进资源表。
 * 超出部分截断并附加标记；发送侧另有 truncateContextByTokens 做 token 预算。
 */
export const MAX_SELECTION_TEXT_CHARS = 20_000;

/** 定位符转成给人看的位置（page:3 → 第 3 页）；未知格式（导图节点 id 等）不展示 */
export function describeSelectionLocator(locator?: string): string | undefined {
  const cells = locator?.match(/^cells:([A-Z]+[1-9]\d*(?::[A-Z]+[1-9]\d*)?(?:,[A-Z]+[1-9]\d*(?::[A-Z]+[1-9]\d*)?)*)$/);
  if (cells) return cells[1];
  const match = locator?.match(/^(page|slide|chapter|section):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/);
  if (!match) return undefined;
  const [, kind, value] = match;
  const defaults: Record<string, string> = {
    page: '第 {{value}} 页',
    slide: '第 {{value}} 张幻灯片',
    chapter: '第 {{value}} 章',
    section: '第 {{value}} 节',
  };
  return t(`selectionRef.locator.${kind}`, { value, defaultValue: defaults[kind] }, 'chatV2');
}

/** 构建 chip / 通知用的来源显示名，如「《机器学习系统》第 47 页」 */
export function buildSelectionDisplayName(source: SelectionRefData['source'], text?: string): string {
  if (source.kind === 'message' && text?.trim()) {
    const normalized = text.replace(/\s+/g, ' ').trim();
    return normalized.length > 36 ? `${normalized.slice(0, 36)}…` : normalized;
  }
  const parts = [source.title, describeSelectionLocator(source.locator)].filter(Boolean);
  const anchor = selectionAnchor(source);
  if ((anchor?.kind === 'pdf' || anchor?.kind === 'note') && !source.pagesContext && text?.trim()) {
    const quote = Array.from(text.replace(/\s+/g, ' ').trim());
    const short = `“${quote.slice(0, 22).join('')}${quote.length > 22 ? '…' : ''}”`;
    if (anchor.kind === 'pdf' && anchor.rect) {
      const { x, y, w, h } = anchor.rect;
      parts.push(`· ↔${Math.round((x + w / 2) * 100)}% ↕${Math.round((y + h / 2) * 100)}%`);
    }
    parts.unshift(parts.length ? `${short} ·` : short);
  }
  if (parts.length > 0) return parts.join(' ');
  return t('selectionRef.fallbackName', { defaultValue: '选区引用' }, 'chatV2');
}

/** 序列化 SelectionRefData（截断在序列化前完成，保证 hash 与存储内容一致） */
export function serializeSelectionRefData(data: SelectionRefData): string {
  const text = data.text.length > MAX_SELECTION_TEXT_CHARS
    ? `${data.text.slice(0, MAX_SELECTION_TEXT_CHARS)}\n…`
    : data.text;
  return JSON.stringify({ ...data, text });
}

// The composer also prepares PDF selections for its own session. Creating
// the reference must not attach it to whichever window is currently active.
export async function createSelectionRef(data: SelectionRefData): Promise<ContextRef> {
  const { text, source } = data;
  const displayName = buildSelectionDisplayName(source, text);
  const createResult = await resourceStoreApi.createOrReuse({
    type: 'retrieval',
    data: serializeSelectionRefData(data),
    // sourceId 仅用于跳转定位（kind=message 时无 VFS 资源，留空）
    sourceId: source.sourceId,
    // 类型与定位已保存在选文的 source 中，读取 VFS 元数据时只接受标准字段。
    metadata: { title: displayName },
  });

  return {
    resourceId: createResult.resourceId,
    hash: createResult.hash,
    typeId: SELECTION_TYPE_ID,
    displayName,
  };
}

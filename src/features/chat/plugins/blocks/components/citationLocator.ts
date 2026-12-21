import {
  findFirstMediaRef,
  formatMediaRefTimestamp,
} from '@/features/learning-hub/apps/views/media/mediaRefTime';
import type { RetrievalSource } from './types';
import type { UnifiedSourceItem } from '../../../components/panels/sourceTypes';

export type CitationLocatorKind =
  | 'media'
  | 'page'
  | 'note'
  | 'mindmap'
  | 'markdown'
  | 'local'
  | 'web'
  | 'none';

export interface CitationLocatorInfo {
  kind: CitationLocatorKind;
  /** 1-based PDF 页码 */
  pageNumber: number | null;
  mediaSeconds: number | null;
  mediaTimestamp: string | null;
  sourceId: string | null;
  resourceType: string | null;
}

/** 来源 URL 也可能是本机文件路径，不能交给会自动补 https:// 的通用打开器。 */
export function getCitationWebUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.hostname ? url : null;
  } catch {
    return null;
  }
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** 正文预览、页图和面板跳转只读取同一条命中，不拼接其他同号命中的字段。 */
export function citationSourceForItem(
  item: UnifiedSourceItem,
  locator?: Partial<Pick<UnifiedSourceItem, 'sourceId' | 'resourceId' | 'resourceType' | 'path' | 'title'>>,
): RetrievalSource {
  return {
    id: item.id,
    type: item.citationType ?? 'rag',
    title: locator?.title || item.title || item.raw?.file_name || '',
    snippet: item.snippet || item.raw?.chunk_text || '',
    url: item.link || item.raw?.url,
    score: item.score,
    metadata: {
      sourceId: firstString(locator?.sourceId, item.sourceId, item.raw?.source_id, item.multimodal?.sourceId),
      resourceId: firstString(locator?.resourceId, item.resourceId),
      resourceType: firstString(locator?.resourceType, item.resourceType, item.raw?.source_type),
      pageIndex: item.pageIndex ?? item.multimodal?.pageIndex,
      timeRange: item.timeRange,
      mediaCitation: item.mediaCitation,
      path: locator?.path || item.path,
    },
  };
}

export function isPrecisionTarget(kind: CitationLocatorKind): boolean {
  return kind === 'page' || kind === 'media' || kind === 'note' || kind === 'mindmap' || kind === 'markdown';
}

/** 与来源面板的跳转约定一致。笔记、导图和 Markdown 的分块索引不是 PDF 页码。 */
export function extractCitationLocator(source: RetrievalSource): CitationLocatorInfo {
  const meta = source.metadata ?? {};
  const raw = source as RetrievalSource & Record<string, unknown>;
  const id = firstString(meta.sourceId, meta.source_id, raw.sourceId, raw.source_id);
  const resourceId = firstString(meta.resourceId, meta.resource_id, raw.resourceId, raw.resource_id);
  const resourceType = firstString(meta.resourceType, meta.resource_type, raw.resourceType, raw.resource_type)?.toLowerCase() ?? null;
  const path = firstString(meta.path, meta.resourcePath, raw.path);
  const url = getCitationWebUrl(source.url);
  const pageIndex = meta.pageIndex ?? meta.page_index ?? raw.pageIndex ?? raw.page_index;
  const range = (meta.timeRange ?? raw.timeRange) as { startMs?: unknown; start_ms?: unknown } | undefined;
  const mediaCitation = firstString(meta.mediaCitation, raw.mediaCitation);
  const parsed = findFirstMediaRef([mediaCitation]);
  const start = range?.startMs ?? range?.start_ms;
  const timed = typeof start === 'number' && Number.isFinite(start) && start >= 0;
  // 历史媒体标记可能保留旧文件的 ID。只有本条来源自己的 ID 或明确列出的别名可用于定位。
  const mismatchedMedia = parsed && id && parsed.resourceId !== id && parsed.resourceId !== resourceId;
  const mediaSeconds = mismatchedMedia ? null : timed ? Math.floor(start / 1000) : parsed?.seconds ?? null;
  const sourceId = id || parsed?.resourceId || resourceId;
  const named = (pattern: RegExp) => pattern.test(path ?? '') || pattern.test(source.title ?? '');

  let kind: CitationLocatorKind = 'none';
  let pageNumber: number | null = null;
  if (sourceId && /^[\w-]+$/.test(sourceId) && source.type !== 'web_search') {
    if (mediaSeconds !== null) {
      kind = 'media';
    } else if (sourceId.startsWith('mm_')) {
      kind = 'mindmap';
    } else if (sourceId.startsWith('note_') || resourceType === 'note') {
      kind = 'note';
    } else if (resourceType === 'markdown' || resourceType === 'md' || named(/\.(md|markdown)$/i)) {
      kind = 'markdown';
    } else if (
      // 转写结果的 pageIndex 是段落位置。时间格式损坏也不能把它当成 PDF 页。
      range == null && !mediaCitation
      && typeof pageIndex === 'number' && Number.isSafeInteger(pageIndex) && pageIndex >= 0
      && Number.isSafeInteger(pageIndex + 1)
      && !['mindmap', 'media', 'audio', 'video', 'epub'].includes(resourceType ?? '')
      && (/^(tb_|file_|att_|res_|doc_)/.test(sourceId)
        || /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(sourceId)
        || resourceType === 'pdf' || resourceType === 'textbook' || named(/\.pdf$/i))
    ) {
      kind = 'page';
      pageNumber = pageIndex + 1;
    }
  }
  if (kind === 'none') {
    if (url) kind = 'web';
    else if (sourceId || path) kind = 'local';
  }
  return {
    kind,
    pageNumber,
    mediaSeconds,
    mediaTimestamp: mediaSeconds !== null ? formatMediaRefTimestamp(mediaSeconds) : null,
    sourceId,
    resourceType,
  };
}

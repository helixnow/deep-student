import { pageSummary, selectedLocation } from './searchLocations';
import type { DstuNode } from './types';

/** FTS snippet 可能包含 <b> / <mark> 高亮标记与 HTML 实体，纯文本展示时还原并剥离 */
export function stripSnippetMarkers(snippet: string): string {
  return snippet
    .replace(/<\/?(?:b|mark)>/gi, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    // 搜索摘要可能在 quote 参数中间被截断。只保留来源标题和页码，
    // 打开动作仍使用原始结果的资源 / 消息 ID。
    .replace(/\[([^\]\n]+)\]\(pdfref:\/\/[^)\s]*(?:\)|$)/gi, '$1')
    .replace(/\[PDF@[a-zA-Z0-9_-]+:\s*(\d+(?:[-,]\d+)*)\]/gi, 'p.$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const INTERNAL_DSTU_SEGMENT_RE =
  /^(?:note|tb|fld|exam|tr|essay|img|att|retrieval|res|file|mm|mindmap)_[A-Za-z0-9_-]+$/;

/** 判断路径是否完全由内部资源 ID 段构成（如 `/note_xxx`、`/fld_a/note_b`） */
export function isInternalDstuPath(path: string | undefined): boolean {
  if (!path) return false;
  const segments = path.split('/').filter(Boolean);
  return segments.length > 0 && segments.every((seg) => INTERNAL_DSTU_SEGMENT_RE.test(seg));
}

function formatReadableDstuPath(path: string | undefined): string {
  if (!path) return '';
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0) return '';
  const readableSegments = segments.filter((seg) => !INTERNAL_DSTU_SEGMENT_RE.test(seg));
  if (readableSegments.length === 0) return '';
  return `/${readableSegments.join('/')}`;
}

/** 格式化 DSTU 搜索结果副标题：正文 snippet 存在时优先展示命中片段并附带可读路径，屏蔽内部 ID 段 */
export function formatDstuSearchSubtitle(node: DstuNode): string {
  const location = selectedLocation(node);
  const excerpt = location?.kind === 'note' ? location.snippet : node.metadata?.snippet;
  const rawSnippet = typeof excerpt === 'string' ? stripSnippetMarkers(excerpt) : '';
  const readablePath = formatReadableDstuPath(node.path);
  if (!rawSnippet) return readablePath;
  return [pageSummary(node), rawSnippet, readablePath].filter(Boolean).join(' · ');
}

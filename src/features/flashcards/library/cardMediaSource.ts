/**
 * 卡片里的媒体出处 `[媒体@{resource_id}:{mm:ss}]` / `[media@{resource_id}:{mm:ss}]`（docs/dev/media-learning §3）
 *
 * 由音视频转写或思维导图摘录制成的卡片，背面会带讲到该知识点的时间锚点。卡片字段走模板渲染
 * （不经 Markdown），锚点原文既不可点也不好读：这里把第一个锚点解析出来，供卡片库与
 * 复习卡面的「▶ mm:ss」跳转按钮使用；复习卡面渲染前再把锚点原文去掉。
 */
import { dispatchTypedEvent } from '@/events/registry';
import { parsePdfRefHref } from '@/components/crepe/plugins/pdfRef/protocol';
import {
  isSemanticAnchorUri,
  parseSemanticAnchor,
  sanitizeSemanticAnchor,
  type SemanticAnchor,
} from '@/ui-kernel/contracts/interop';
import type { ReviewCard } from '../store/fsrsReviewStore';

export interface MediaRefTarget {
  resourceId: string;
  seconds: number;
  /** 原文时间标签（mm:ss / h:mm:ss） */
  label: string;
}

export type CardMediaSource = MediaRefTarget;

/** 秒 → `mm:ss`（≥ 1 小时为 `h:mm:ss`），向下取整到秒 */
export function formatMediaRefTimestamp(totalSeconds: number): string {
  const sec = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * `mm:ss` / `h:mm:ss`（容忍 `[…]` 包裹、空白与超 59 的分钟数）→ 秒。
 * 秒位必须 < 60；非法返回 null。
 */
export function parseMediaRefTimestamp(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, '').trim();
  if (!/^\d{1,3}(?::\d{1,3}){1,2}$/.test(trimmed)) return null;
  const parts = trimmed.split(':').map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const secs = parts[parts.length - 1];
  if (secs >= 60) return null;
  if (parts.length === 3) {
    if (parts[1] >= 60) return null;
    return parts[0] * 3600 + parts[1] * 60 + secs;
  }
  return parts[0] * 60 + secs;
}

/** `[媒体@{resource_id}:{mm:ss}]`（兼容 `媒体` 与 `@` 间可选空格）的正则源 */
export const MEDIA_REF_PATTERN_SOURCE = String.raw`\[媒体\s*@\s*([^\s:\]]+):(\d{1,3}(?::\d{1,3}){1,2})\]`;

/** 派发 `media-ref:open` 打开音视频资源并跳转到目标秒数（经典壳与 Workbench 双栈监听） */
export function openCardMediaSource(
  resourceId: string,
  seconds: number,
  sourceWindowId?: string,
): void {
  if (
    typeof resourceId !== 'string' ||
    resourceId.length === 0 ||
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    seconds < 0
  ) {
    return;
  }
  dispatchTypedEvent(
    'media-ref:open',
    sourceWindowId ? { resourceId, seconds, sourceWindowId } : { resourceId, seconds },
    'document',
  );
}

/** 依次扫描文本，返回第一个合法的 `[媒体@id:mm:ss]` 引用 */
export function findFirstMediaRef(texts: Array<string | null | undefined>): MediaRefTarget | null {
  for (const text of texts) {
    if (!text) continue;
    const re = new RegExp(MEDIA_REF_PATTERN_SOURCE, 'g');
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const seconds = parseMediaRefTimestamp(match[2]);
      if (seconds !== null) return { resourceId: match[1], seconds, label: match[2] };
    }
  }
  return null;
}

/**
 * 归一化语义锚点 URI：兼容外部或历史写入的 `ds-anchor://v1/mindmap/<id>?nodeId=<nodeId>` 查询键，
 * 统一转换为内核标准 `?node=<nodeId>` 后交由 `parseSemanticAnchor` 严格校验。
 */
export function normalizeSemanticAnchorUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('ds-anchor://v1/mindmap/')) return trimmed;
  const qIdx = trimmed.indexOf('?');
  if (qIdx === -1) return trimmed;
  const head = trimmed.slice(0, qIdx);
  const query = trimmed.slice(qIdx + 1);
  if (/(?:^|&)node=/.test(query) || !/(?:^|&)nodeId=/.test(query)) return trimmed;
  return `${head}?${query.replace(/(^|&)nodeId=/, '$1node=')}`;
}

/** 解析卡片字段中的 `AnchorsJson`（兼容 `SemanticAnchor[]` 与 `ds-anchor://v1/...` 字符串数组） */
export function parseCardAnchorsJson(raw: string | null | undefined): SemanticAnchor[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: SemanticAnchor[] = [];
    for (const item of parsed) {
      if (typeof item === 'string') {
        const normalized = normalizeSemanticAnchorUri(item);
        if (isSemanticAnchorUri(normalized)) {
          const anchor = parseSemanticAnchor(normalized);
          if (anchor) out.push(anchor);
        }
      } else if (item && typeof item === 'object') {
        const anchor = sanitizeSemanticAnchor(item as SemanticAnchor);
        if (anchor) out.push(anchor);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Live projections and exported cards use different names. A malformed field must not hide the other. */
export function readSupplementaryCardAnchors(
  fields: Record<string, string | undefined> | null | undefined,
): SemanticAnchor[] {
  return [
    ...parseCardAnchorsJson(fields?._source_anchors_extra),
    ...parseCardAnchorsJson(fields?.AnchorsJson),
  ];
}

/**
 * 兼容 `[媒体@file_xxx:01:23]` 以及带空格的 `[媒体 @file_xxx:01:23]` / `[media @file_xxx:01:23]`。
 */
const FLEXIBLE_MEDIA_REF_PATTERN_SOURCE =
  '\\[(?:媒体|media)\\s*@\\s*([^\\s:\\]]+?)\\s*:\\s*(\\d{1,3}(?::\\d{1,3}){1,2})\\]';
const BARE_MEDIA_REF_PATTERN_SOURCE =
  '(?:文献\\s+)?(?:媒体|media)\\s*@\\s*((?:file|att|res|tb)_[A-Za-z0-9_-]+)\\s*:\\s*(\\d{1,3}(?::\\d{1,3}){1,2})';
const FLEXIBLE_MEDIA_REF_RE = new RegExp(
  `${FLEXIBLE_MEDIA_REF_PATTERN_SOURCE}|${BARE_MEDIA_REF_PATTERN_SOURCE}`,
  'gi',
);
const HAS_MEDIA_REF_HINT_RE = /(?:\[(?:媒体|media)\s*@|(?:媒体|media)\s*@\s*(?:file|att|res|tb)_)/i;
const MARKDOWN_SEMANTIC_LINK_RE = /\[((?:\\.|[^\]])+)\]\((ds-anchor:\/\/v1\/[^\s)]+)\)/g;

/** 依次扫描文本，返回第一个合法的媒体出处（兼容空格、中英文前缀与裸 ID） */
export function findCardMediaSource(texts: Array<string | null | undefined>): CardMediaSource | null {
  const canonical = findFirstMediaRef(texts);
  if (canonical) return canonical;
  for (const text of texts) {
    if (!text || !HAS_MEDIA_REF_HINT_RE.test(text)) continue;
    FLEXIBLE_MEDIA_REF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FLEXIBLE_MEDIA_REF_RE.exec(text)) !== null) {
      const resourceId = (match[1] ?? match[3] ?? '').trim();
      const seconds = parseMediaRefTimestamp(match[2] ?? match[4] ?? '');
      if (resourceId && seconds !== null) {
        return { resourceId, seconds, label: formatMediaRefTimestamp(seconds) };
      }
    }
  }
  return null;
}

/** 行首的「出处：」标签连同锚点一起去掉；$1 保留行首分隔符 */
const LABELED_MEDIA_REF_RE = new RegExp(
  `(^|\\n|>)[ \\t]*(?:(?:出处|来源|依据|文献|source)[ \\t]*[:：]?[ \\t]*)?(?:${MEDIA_REF_PATTERN_SOURCE}|${FLEXIBLE_MEDIA_REF_PATTERN_SOURCE}|${BARE_MEDIA_REF_PATTERN_SOURCE})`,
  'gi',
);
const ANY_MEDIA_REF_RE = new RegExp(
  `${MEDIA_REF_PATTERN_SOURCE}|${FLEXIBLE_MEDIA_REF_PATTERN_SOURCE}|${BARE_MEDIA_REF_PATTERN_SOURCE}`,
  'gi',
);

function unwrapSemanticAnchorMarkdownLinks(text: string): string {
  if (!text.includes('ds-anchor://v1/')) return text;
  return text.replace(MARKDOWN_SEMANTIC_LINK_RE, (fullMatch, rawLabel: string, rawUri: string) => {
    const normalized = normalizeSemanticAnchorUri(rawUri);
    if (!parseSemanticAnchor(normalized)) return fullMatch;
    const cleanLabel = rawLabel.replace(/\\([[\]])/g, '$1');
    return `[${cleanLabel}]`;
  });
}

/** Library previews and speech use the label, never the encoded PDF quote. */
export function readablePdfReferences(text: string): string {
  if (!text.includes('pdfref://')) return text;
  return text.replace(/\[((?:\\.|[^\]])+)\]\((pdfref:\/\/[^\s)]+)\)/g,
    (original, label: string, uri: string) => parsePdfRefHref(uri) ? label : original);
}

/** 去掉文本里的媒体出处锚点，以及它留下的空段落与末尾空行 / <br> */
export function stripCardMediaSourceRefs(text: string): string {
  const unwrapped = unwrapSemanticAnchorMarkdownLinks(readablePdfReferences(text));
  if (!HAS_MEDIA_REF_HINT_RE.test(unwrapped)) return unwrapped;
  return unwrapped
    .replace(LABELED_MEDIA_REF_RE, '$1')
    .replace(ANY_MEDIA_REF_RE, '')
    .replace(/<(p|div|span)[^>]*>\s*<\/\1>/gi, '')
    .replace(/(?:\s|<br\s*\/?>|&nbsp;)+$/i, '');
}

/** 复习卡面用：各文本字段去掉媒体出处并将语义反链收拢为干净标签（跳转入口由卡面浮层按钮承载） */
export function withoutCardMediaSourceRefs(card: ReviewCard): ReviewCard {
  // Quick cards append the same Source field for export. It has its own
  // page button on the reverse, so leave just the answer on the card face.
  const fields = card.extraFields;
  const footer = fields?._origin_kind === 'pdf-quick-local' && fields._source_anchor && fields.Source
    ? fields.Source : null;
  const answer = (value: string) => stripCardMediaSourceRefs(
    footer && (value === footer || value.endsWith('\n\n' + footer))
      ? value.slice(0, -footer.length).trimEnd() : value,
  );
  return {
    ...card,
    front: stripCardMediaSourceRefs(card.front ?? ''),
    back: answer(card.back ?? ''),
    text: typeof card.text === 'string' ? stripCardMediaSourceRefs(card.text) : card.text,
    extraFields: card.extraFields
      ? Object.fromEntries(Object.entries(card.extraFields).map(([key, value]) => [
        key,
        key.startsWith('_') || key === 'AnchorsJson'
          ? value
          : typeof value === 'string'
            ? (key === 'Back' || key === 'Extra' ? answer(value) : stripCardMediaSourceRefs(value))
            : value,
      ]))
      : card.extraFields,
  };
}

/** 复习卡（camelCase 字段）的出处 */
export function findReviewCardMediaSource(card: ReviewCard | null | undefined): CardMediaSource | null {
  if (!card) return null;
  const fromTexts = findCardMediaSource(cardMediaSourceTexts({
    back: card.back,
    front: card.front,
    text: card.text,
    fields: card.extraFields,
  }));
  if (fromTexts) return fromTexts;
  const rawAnchor = card.extraFields?._source_anchor?.trim();
  if (rawAnchor) {
    const parsed = parseSemanticAnchor(normalizeSemanticAnchorUri(rawAnchor));
    if (parsed?.kind === 'media') {
      const seconds = Math.max(0, parsed.startMs / 1000);
      return {
        resourceId: parsed.resourceId,
        seconds,
        label: formatMediaRefTimestamp(seconds),
      };
    }
  }
  const fromAnchorsJson = readSupplementaryCardAnchors(card.extraFields).find(
    (anchor): anchor is Extract<SemanticAnchor, { kind: 'media' }> => anchor.kind === 'media',
  );
  if (fromAnchorsJson) {
    const seconds = Math.max(0, fromAnchorsJson.startMs / 1000);
    return {
      resourceId: fromAnchorsJson.resourceId,
      seconds,
      label: formatMediaRefTimestamp(seconds),
    };
  }
  return null;
}

const INTERNAL_PROVENANCE_FIELD_KEYS = new Set([
  '_source_anchor',
  '_source_anchors_extra',
  '_source_origin',
  'AnchorsJson',
  'SourceMindMapId',
  'SourceNodeId',
]);

/** 卡片的全部可见文本字段（背面优先：出处约定写在背面末尾；跳过内部溯源 JSON 字段避免误匹配） */
export function cardMediaSourceTexts(card: {
  back?: string | null;
  front?: string | null;
  text?: string | null;
  fields?: Record<string, string> | null;
  extra_fields?: Record<string, string> | null;
}): string[] {
  const collectFieldValues = (record?: Record<string, string> | null): string[] => {
    if (!record) return [];
    const values: string[] = [];
    for (const [key, value] of Object.entries(record)) {
      if (INTERNAL_PROVENANCE_FIELD_KEYS.has(key)) continue;
      if (typeof value === 'string' && value) values.push(value);
    }
    return values;
  };
  return [
    card.back ?? '',
    card.front ?? '',
    card.text ?? '',
    ...collectFieldValues(card.fields),
    ...collectFieldValues(card.extra_fields),
  ];
}

/**
 * 卡片出处：卡片库行与复习会话共用的「查看来源」解析与跳转。
 *
 * 优先级：单卡语义锚点 (`_source_anchor`) > 导图节点溯源 (`SourceMindMapId` + `SourceNodeId` / `AnchorsJson`) >
 * 制卡来源笔记 / 带页码资料 > 音视频时间点 > 纯资料引用 > 语义反链 / `[PDF@id:页]` > 生成它的聊天会话。
 * 复习会话拿到的到期卡不带来源字段时，按卡片 id 回查卡片库补齐。
 */
import { dispatchTypedEvent } from '@/events/registry';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import i18n from '@/i18n';
import { distinguishReviewLabels, reviewAnchorLocation } from '@/platform/navigation/reviewAnchorLabels';
import { showMountedReviewSource } from '@/platform/navigation/reviewAnchorNavigation';
import { isWorkbenchHostEnabled } from '@/shared/workbenchHost';
import { isMobilePlatform } from '@/utils/platform';
import type { AnkiLibraryCard } from '@/types';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import {
  formatAnchorShortLocator,
  isSemanticAnchorUri,
  parseSemanticAnchor,
  serializeSemanticAnchor,
  type SemanticAnchor,
} from '@/ui-kernel/contracts/interop';
import { invoke } from '@tauri-apps/api/core';
import {
  cardMediaSourceTexts,
  findCardMediaSource,
  formatMediaRefTimestamp,
  normalizeSemanticAnchorUri,
  openCardMediaSource,
  readSupplementaryCardAnchors,
  parseMediaRefTimestamp,
  type CardMediaSource,
} from './library/cardMediaSource';

export interface CardSourceRef {
  kind?: string;
  id?: string;
  title?: string;
  page?: number;
  quote?: string;
  anchorUri?: string;
  locatorLabel?: string;
  startMs?: number;
  seconds?: number;
}

export type CardSourceTarget =
  | { kind: 'anchor'; anchorUri: string; locatorLabel: string }
  | { kind: 'ref'; ref: CardSourceRef }
  | { kind: 'media'; media: CardMediaSource }
  | { kind: 'chat'; sessionId: string };

export interface CardUnderlyingAnchor {
  kind: SemanticAnchor['kind'];
  anchorUri: string;
  locatorLabel: string;
}

const PDF_REF_IN_FIELD = /\[PDF@([A-Za-z0-9_-]+):\s*(\d+)/;
const MARKDOWN_SEMANTIC_LINK_RE = /\[((?:\\.|[^\]])+)\]\((ds-anchor:\/\/v1\/[^\s)]+)\)/g;
const MEDIA_REF_ALT_RE = /\[(?:媒体|media)\s*@\s*([^\s:\]]+?)\s*:\s*(\d{1,3}(?::\d{1,3}){1,2})\]/gi;
const BRACKET_TIMESTAMP_RE = /\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g;
const MEDIA_FILE_EXT_RE = /\.(?:mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|ogg|opus|flac|aac|bilibili)$/i;
const PDF_FOCUS_RETRY_DELAYS_MS = [0, 250, 800, 1600, 3000, 5000] as const;

const activePdfFocusCleanups = new Map<string, () => void>();

function parseNormalizedSemanticAnchor(raw: string | null | undefined): SemanticAnchor | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const normalized = normalizeSemanticAnchorUri(raw);
  if (!isSemanticAnchorUri(normalized)) return null;
  return parseSemanticAnchor(normalized);
}

function safeSerializeSemanticAnchor(anchor: SemanticAnchor): string | null {
  try {
    return serializeSemanticAnchor(anchor);
  } catch {
    return null;
  }
}

function mediaSourceFromSemanticAnchor(anchorUri: string): CardMediaSource | null {
  const parsed = parseNormalizedSemanticAnchor(anchorUri);
  if (!parsed || parsed.kind !== 'media') return null;
  const seconds = Math.max(0, parsed.startMs / 1000);
  return {
    resourceId: parsed.resourceId,
    seconds,
    label: formatMediaRefTimestamp(seconds),
  };
}

function findMediaRefInTexts(texts: Array<string | null | undefined>): CardMediaSource | null {
  const canonical = findCardMediaSource(texts);
  if (canonical) return canonical;
  for (const text of texts) {
    if (!text) continue;
    MEDIA_REF_ALT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MEDIA_REF_ALT_RE.exec(text)) !== null) {
      const seconds = parseMediaRefTimestamp(match[2]);
      if (seconds !== null) {
        return { resourceId: match[1], seconds, label: formatMediaRefTimestamp(seconds) };
      }
    }
  }
  return null;
}

function isMediaResourceRef(ref: CardSourceRef): boolean {
  if (ref.kind === 'media') return true;
  if (typeof ref.anchorUri === 'string') {
    const parsed = parseNormalizedSemanticAnchor(ref.anchorUri);
    if (parsed?.kind === 'media') return true;
  }
  if (typeof ref.title === 'string' && MEDIA_FILE_EXT_RE.test(ref.title.trim())) return true;
  return false;
}

function findMediaSourceFromRef(
  ref: CardSourceRef,
  texts: Array<string | null | undefined> = [],
): CardMediaSource | null {
  if (typeof ref.anchorUri === 'string') {
    const fromUri = mediaSourceFromSemanticAnchor(ref.anchorUri);
    if (fromUri) return fromUri;
  }
  if (typeof ref.id === 'string') {
    const fromId = mediaSourceFromSemanticAnchor(ref.id);
    if (fromId) return fromId;
  }
  const resourceId = typeof ref.id === 'string' ? ref.id.trim() : '';
  if (!resourceId) return null;
  if (typeof ref.startMs === 'number' && Number.isFinite(ref.startMs) && ref.startMs >= 0) {
    const seconds = ref.startMs / 1000;
    return { resourceId, seconds, label: formatMediaRefTimestamp(seconds) };
  }
  if (typeof ref.seconds === 'number' && Number.isFinite(ref.seconds) && ref.seconds >= 0) {
    return { resourceId, seconds: ref.seconds, label: formatMediaRefTimestamp(ref.seconds) };
  }
  if (isMediaResourceRef(ref)) {
    for (const text of [ref.quote, ...texts]) {
      if (!text) continue;
      BRACKET_TIMESTAMP_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = BRACKET_TIMESTAMP_RE.exec(text)) !== null) {
        const seconds = parseMediaRefTimestamp(match[1]);
        if (seconds !== null) {
          return { resourceId, seconds, label: formatMediaRefTimestamp(seconds) };
        }
      }
    }
  }
  return null;
}

async function openSemanticAnchorUri(anchorUri: string, source: string): Promise<void> {
  const parsed = parseNormalizedSemanticAnchor(anchorUri);
  // 手机的资料库阅读器可能仍挂载在相邻屏上。只在该页面内翻页不会呈现它，
  // 还会绕过「返回复习」。用与普通资料出处相同的导航和选文定位。
  if (parsed?.kind === 'pdf' && !parsed.rect && isMobilePlatform() && !isWorkbenchHostEnabled()) {
    dispatchResourceNavigation(parsed.resourceId, { page: parsed.page, quote: parsed.quote, source });
    return;
  }
  const canonicalUri = parsed ? (safeSerializeSemanticAnchor(parsed) ?? anchorUri) : anchorUri;
  const result = await getAppKernel().anchors.reveal(canonicalUri, { splitIfClosed: true, pulse: true });
  if (!result.ok) throw new Error('Unable to open the card source');
  if (result.outcome === 'opened-via-host' && !(parsed?.kind === 'custom' && parsed.namespace === 'browser')) {
    showGlobalNotification('info', i18n.t('flashcards:session.sourcePositionUnavailable'));
  }
  if (result.outcome === 'revealed-in-open-pane' && parsed) showMountedReviewSource(parsed, source);
}

function dispatchResourceNavigation(
  resourceId: string,
  options: { page?: number; quote?: string; source: string },
): void {
  const cleanId = resourceId.trim();
  if (!cleanId) return;
  const dstuPath = cleanId.startsWith('/') ? cleanId : `/${cleanId}`;
  const validPage =
    typeof options.page === 'number' && Number.isInteger(options.page) && options.page >= 1
      ? options.page
      : undefined;
  const cleanQuote = options.quote?.trim().slice(0, 200);

  activePdfFocusCleanups.get(cleanId)?.();

  // 经典壳的 pdf-ref:open 由聊天面板消费。避免隐藏面板抢先处理资料库的跳页请求。
  if (isWorkbenchHostEnabled()) {
    dispatchTypedEvent(
      'pdf-ref:open',
      {
        sourceId: cleanId,
        path: dstuPath,
        ...(validPage !== undefined ? { pageNumber: validPage } : {}),
        ...(cleanQuote ? { quote: cleanQuote } : {}),
      },
      'document',
    );
  }
  dispatchTypedEvent('NAVIGATE_TO_VIEW', {
    view: 'learning-hub',
    openResource: dstuPath,
    ...(options.source === 'flashcards-review' ? { returnTo: 'flashcards' } : {}),
  });

  if (validPage === undefined && !cleanQuote) return;

  const timers: ReturnType<typeof setTimeout>[] = [];
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    while (timers.length > 0) {
      const timer = timers.pop();
      if (timer !== undefined) clearTimeout(timer);
    }
    if (activePdfFocusCleanups.get(cleanId) === stop) {
      activePdfFocusCleanups.delete(cleanId);
    }
  };
  activePdfFocusCleanups.set(cleanId, stop);

  const sendFocus = () => {
    if (stopped) return;
    let acked = false;
    dispatchTypedEvent(
      'pdf-ref:focus',
      {
        sourceId: cleanId,
        path: dstuPath,
        ...(validPage !== undefined ? { pageNumber: validPage } : {}),
        ...(cleanQuote ? { quote: cleanQuote } : {}),
        acknowledge: (result: boolean | { handled?: boolean }) => {
          if (result === true || (typeof result === 'object' && result !== null && result.handled === true)) {
            acked = true;
            stop();
          }
        },
        isStale: () => stopped,
      },
      'document',
    );
    if (acked) stop();
  };

  for (const delay of PDF_FOCUS_RETRY_DELAYS_MS) {
    if (delay <= 0) {
      sendFocus();
      if (stopped) break;
    } else {
      timers.push(setTimeout(sendFocus, delay));
    }
  }
}

/**
 * 打开制卡来源：语义锚点直接走 `kernel.anchors.reveal`；音视频时间戳走 `media-ref:open`；
 * 笔记走 `DSTU_OPEN_NOTE`；导图/题库走语义锚点；资料走 `pdf-ref:open` + 带回执跳页。
 */
export function openCardSourceRef(ref: CardSourceRef, source = 'flashcards-library'): Promise<void> | void {
  if (ref.anchorUri) {
    const parsedAnchor = parseNormalizedSemanticAnchor(ref.anchorUri);
    if (parsedAnchor) {
      return openSemanticAnchorUri(ref.anchorUri, source);
    }
  }
  if (!ref.id) return;
  if (parseNormalizedSemanticAnchor(ref.id)) {
    return openSemanticAnchorUri(ref.id, source);
  }
  const refMedia = findMediaSourceFromRef(ref);
  if (refMedia) {
    openCardMediaSource(refMedia.resourceId, refMedia.seconds);
    return;
  }
  if (ref.kind === 'note') {
    dispatchTypedEvent('DSTU_OPEN_NOTE', { noteId: ref.id, source });
    return;
  }
  if (ref.kind === 'mindmap') {
    const uri = safeSerializeSemanticAnchor({ kind: 'mindmap', resourceId: ref.id });
    if (uri) return openSemanticAnchorUri(uri, source);
    return;
  }
  if (ref.kind === 'qbank') {
    const uri = safeSerializeSemanticAnchor({ kind: 'qbank', resourceId: ref.id });
    if (uri) return openSemanticAnchorUri(uri, source);
    return;
  }
  dispatchResourceNavigation(ref.id, { page: ref.page, quote: ref.quote, source });
}

/** 通过 workbench 公共入口懒加载打开聊天会话，避免深路径依赖聊天内部文件。 */
export function jumpToChatSession(sessionId: string): void {
  void import('@/features/workbench')
    .then(({ openChatSession }) => {
      openChatSession(sessionId);
    })
    .catch(() => {
      // 跳转失败静默降级：来源信息本身仍在界面上展示
    });
}

export interface CardSourceInput {
  sourceRef?: AnkiLibraryCard['sourceRef'] | CardSourceRef | string | null;
  source_ref?: string | null;
  sourceSessionId?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  extraFields?: Record<string, string> | null;
  extra_fields?: Record<string, string> | null;
  fields?: Record<string, string> | null;
}

function readCardFieldValue(
  card: Partial<CardSourceInput> | null | undefined,
  key: string,
): string | null {
  if (!card) return null;
  for (const record of [card.extraFields, card.extra_fields, card.fields]) {
    const val = record?.[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function extractPerCardSemanticAnchorCandidate(
  card: Partial<CardSourceInput> | null | undefined,
): SemanticAnchor | null {
  if (!card) return null;
  const refObj =
    card.sourceRef && typeof card.sourceRef === 'object' ? (card.sourceRef as CardSourceRef) : null;
  const candidates: Array<unknown> = [
    card.extraFields?._source_anchor,
    card.extra_fields?._source_anchor,
    card.fields?._source_anchor,
    typeof card.source_ref === 'string' ? card.source_ref : undefined,
    typeof card.sourceRef === 'string' ? card.sourceRef : undefined,
    refObj?.id,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const parsed = parseNormalizedSemanticAnchor(raw);
    if (parsed) return parsed;
  }
  return null;
}

function extractCardAnchorsJsonList(
  card: Partial<CardSourceInput> | null | undefined,
): SemanticAnchor[] {
  return readSupplementaryCardAnchors({
    _source_anchors_extra: readCardFieldValue(card, '_source_anchors_extra') ?? undefined,
    AnchorsJson: readCardFieldValue(card, 'AnchorsJson') ?? undefined,
  });
}

function extractInlineSemanticAnchorsFromTexts(
  texts: Array<string | null | undefined>,
): SemanticAnchor[] {
  const out: SemanticAnchor[] = [];
  for (const text of texts) {
    if (!text || !text.includes('ds-anchor://v1/')) continue;
    MARKDOWN_SEMANTIC_LINK_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MARKDOWN_SEMANTIC_LINK_RE.exec(text)) !== null) {
      const parsed = parseNormalizedSemanticAnchor(match[2]);
      if (parsed) out.push(parsed);
    }
  }
  return out;
}

function extractMindMapProvenanceAnchor(
  card: Partial<CardSourceInput> | null | undefined,
  anchorsFromJson: SemanticAnchor[],
): SemanticAnchor | null {
  if (!card) return null;
  const refObj =
    card.sourceRef && typeof card.sourceRef === 'object' ? (card.sourceRef as CardSourceRef) : null;
  const sourceMindMapId =
    readCardFieldValue(card, 'SourceMindMapId') ??
    (refObj?.kind === 'mindmap' && typeof refObj.id === 'string' ? refObj.id.trim() : null) ??
    (card.sourceType === 'mindmap' && typeof card.sourceId === 'string' ? card.sourceId.trim() : null);
  const sourceNodeId = readCardFieldValue(card, 'SourceNodeId');

  if (sourceMindMapId && sourceNodeId) {
    const matchedJson = anchorsFromJson.find(
      (a): a is Extract<SemanticAnchor, { kind: 'mindmap' }> =>
        a.kind === 'mindmap' && a.resourceId === sourceMindMapId && a.nodeId === sourceNodeId,
    );
    if (matchedJson) return matchedJson;
    return {
      kind: 'mindmap',
      resourceId: sourceMindMapId,
      nodeId: sourceNodeId,
    };
  }

  const mindmapAnchorFromJson = anchorsFromJson.find(
    (a): a is Extract<SemanticAnchor, { kind: 'mindmap' }> =>
      a.kind === 'mindmap' &&
      Boolean(a.nodeId) &&
      (!sourceMindMapId || a.resourceId === sourceMindMapId),
  );
  if (mindmapAnchorFromJson) return mindmapAnchorFromJson;

  if (sourceMindMapId && !refObj?.anchorUri) {
    return {
      kind: 'mindmap',
      resourceId: sourceMindMapId,
    };
  }
  return null;
}

function toAnchorTarget(anchor: SemanticAnchor): CardSourceTarget | null {
  const anchorUri = safeSerializeSemanticAnchor(anchor);
  if (!anchorUri) return null;
  return {
    kind: 'anchor',
    anchorUri,
    locatorLabel: formatAnchorShortLocator(anchor),
  };
}

/**
 * 解析卡片关联的音视频时间戳出处（供「▶ mm:ss」徽标与跳转共用）：
 * 单卡 `_source_anchor` > 单卡正背面 `[媒体@id:mm:ss]` > `sourceRef.anchorUri` / `startMs` / `seconds` / `AnchorsJson`。
 */
export function resolveCardMediaSource(
  card: Partial<CardSourceInput> | null | undefined,
  texts: Array<string | null | undefined> = [],
): CardMediaSource | null {
  const perCardAnchor = extractPerCardSemanticAnchorCandidate(card);
  if (perCardAnchor?.kind === 'media') {
    const seconds = Math.max(0, perCardAnchor.startMs / 1000);
    return {
      resourceId: perCardAnchor.resourceId,
      seconds,
      label: formatMediaRefTimestamp(seconds),
    };
  }
  const fromTexts = findMediaRefInTexts(texts);
  if (fromTexts) return fromTexts;
  const refObj =
    card?.sourceRef && typeof card.sourceRef === 'object' ? (card.sourceRef as CardSourceRef) : null;
  if (refObj) {
    const fromRef = findMediaSourceFromRef(refObj, texts);
    if (fromRef) return fromRef;
  }
  const mediaFromJson = extractCardAnchorsJsonList(card).find(
    (anchor): anchor is Extract<SemanticAnchor, { kind: 'media' }> => anchor.kind === 'media',
  );
  if (mediaFromJson) {
    const seconds = Math.max(0, mediaFromJson.startMs / 1000);
    return {
      resourceId: mediaFromJson.resourceId,
      seconds,
      label: formatMediaRefTimestamp(seconds),
    };
  }
  return null;
}

/** The first media cue has its own play button. Preserve the rest, including distinct regions on one page. */
export function resolveCardUnderlyingAnchors(
  card: Partial<CardSourceInput> | null | undefined,
  texts: Array<string | null | undefined> = [],
  includePrimary = false,
): CardUnderlyingAnchor[] {
  const source = resolveCardSource(card, texts);
  const primary = source?.kind === 'anchor' ? parseNormalizedSemanticAnchor(source.anchorUri) : null;
  const candidates = [
    ...(primary ? [primary] : []),
    ...extractCardAnchorsJsonList(card),
    ...extractInlineSemanticAnchorsFromTexts(texts),
  ];
  const media = candidates.some(a => a.kind === 'media') ? resolveCardMediaSource(card, texts) : null;
  const seen = new Set<string>();
  const out: CardUnderlyingAnchor[] = [];
  const labels: Array<{ label: string; hint?: string }> = [];
  let hasMediaButton = false;
  for (const anchor of candidates) {
    const uri = safeSerializeSemanticAnchor(anchor);
    if (!uri) continue;
    const location = reviewAnchorLocation(anchor);
    if (seen.has(location)) continue;
    seen.add(location);
    if (anchor.kind === 'media' && !hasMediaButton && media?.resourceId === anchor.resourceId
      && media.seconds === anchor.startMs / 1000) {
      hasMediaButton = true;
      continue;
    }
    const label = formatAnchorShortLocator(anchor) ||
      (anchor.kind === 'custom' ? anchor.locator : anchor.label) || '';
    labels.push({ label, hint: ('quote' in anchor && anchor.quote) || anchor.label });
    out.push({ kind: anchor.kind, anchorUri: uri, locatorLabel: label });
  }

  const uniqueLabels = distinguishReviewLabels(labels);
  out.forEach((anchor, i) => { anchor.locatorLabel = uniqueLabels[i]; });
  return !includePrimary && source?.kind === 'anchor'
    ? out.filter(anchor => anchor.anchorUri !== source.anchorUri)
    : out;
}

/** 只看卡片自身能解析出的出处：单卡语义锚点 URI、导图节点锚点、笔记/带页码资料、音视频时间点、纯资料引用、语义反链/PDF 页码引用、生成会话。 */
export function resolveCardSource(
  card: Partial<CardSourceInput> | null | undefined,
  texts: Array<string | null | undefined> = [],
): CardSourceTarget | null {
  const perCardAnchor = extractPerCardSemanticAnchorCandidate(card);
  if (perCardAnchor) {
    const target = toAnchorTarget(perCardAnchor);
    if (target) return target;
  }

  const anchorsFromJson = extractCardAnchorsJsonList(card);
  const refObj =
    card?.sourceRef && typeof card.sourceRef === 'object' ? (card.sourceRef as CardSourceRef) : null;
  const refAnchor = refObj?.anchorUri ? parseNormalizedSemanticAnchor(refObj.anchorUri) : null;

  // SourceMindMapId + SourceNodeId（及 AnchorsJson 中的导图节点锚点）优先精确定位到具体导图节点，
  // 即使 sourceRef 仅携带导图级 `{ kind: 'mindmap', id: mapId }` 也不退化为根节点。
  const mindmapNodeAnchor = extractMindMapProvenanceAnchor(card, anchorsFromJson);
  if (
    mindmapNodeAnchor &&
    mindmapNodeAnchor.kind === 'mindmap' &&
    (mindmapNodeAnchor.nodeId || (!refAnchor && !refObj?.id))
  ) {
    const target = toAnchorTarget(mindmapNodeAnchor);
    if (target) return target;
  }

  if (refAnchor && refAnchor.kind !== 'media') {
    const target = toAnchorTarget(refAnchor);
    if (target) return target;
  }

  const ref = refObj && typeof refObj.id === 'string' && refObj.id ? refObj : null;
  if (ref && (ref.kind === 'note' || (typeof ref.page === 'number' && Number.isFinite(ref.page) && ref.page > 0))) {
    return { kind: 'ref', ref };
  }

  // AnchorsJson 中的非媒体精确锚点（如 PDF 1-based 页码、笔记块、题目锚点）优于无页码的裸资料引用
  const nonMediaJsonAnchor = anchorsFromJson.find((anchor) => anchor.kind !== 'media');
  if (nonMediaJsonAnchor) {
    const target = toAnchorTarget(nonMediaJsonAnchor);
    if (target) return target;
  }

  // Per-card media timestamp (`[媒体@id:00:13]`) takes precedence over bare resource `sourceRef`
  // AND over batch-level media `sourceRef.anchorUri` so whole-lecture cards jump to their own cue.
  const mediaFromTexts = findMediaRefInTexts(texts);
  if (mediaFromTexts) return { kind: 'media', media: mediaFromTexts };

  if (refAnchor && refAnchor.kind === 'media') {
    const target = toAnchorTarget(refAnchor);
    if (target) return target;
  }

  const mediaJsonAnchor = anchorsFromJson.find((anchor) => anchor.kind === 'media');
  if (mediaJsonAnchor) {
    const target = toAnchorTarget(mediaJsonAnchor);
    if (target) return target;
  }

  if (ref) {
    const mediaFromRef = findMediaSourceFromRef(ref, texts);
    if (mediaFromRef) return { kind: 'media', media: mediaFromRef };
    return { kind: 'ref', ref };
  }

  const inlineAnchors = extractInlineSemanticAnchorsFromTexts(texts);
  if (inlineAnchors.length > 0) {
    const target = toAnchorTarget(inlineAnchors[0]);
    if (target) return target;
  }

  for (const text of texts) {
    const match = text ? PDF_REF_IN_FIELD.exec(text) : null;
    if (match) return { kind: 'ref', ref: { kind: 'resource', id: match[1], page: Math.max(1, Number(match[2])) } };
  }
  const legacySessionId =
    card?.sourceType === 'chat_session' && typeof card.sourceId === 'string' ? card.sourceId.trim() : '';
  const sessionId = card?.sourceSessionId?.trim() || legacySessionId;
  return sessionId ? { kind: 'chat', sessionId } : null;
}

export function openCardSourceTarget(
  target: CardSourceTarget,
  source = 'flashcards-library',
): Promise<void> | void {
  if (target.kind === 'anchor') {
    return openSemanticAnchorUri(target.anchorUri, source);
  }
  if (target.kind === 'ref') return openCardSourceRef(target.ref, source);
  else if (target.kind === 'media') openCardMediaSource(target.media.resourceId, target.media.seconds);
  else jumpToChatSession(target.sessionId);
}

/** 直接按卡号取来源。相同题面、空题面和多页卡库均不影响定位。 */
export async function findLibraryCard(cardId: string): Promise<AnkiLibraryCard | null> {
  const id = cardId.trim();
  if (!id) return null;
  return invoke<AnkiLibraryCard | null>('get_anki_library_card_content', { cardId: id });
}

export { cardMediaSourceTexts };

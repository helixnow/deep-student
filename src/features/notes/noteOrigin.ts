/**
 * 笔记来源（溯源回链）：笔记从哪次对话 / 哪份资料的哪一页来，并能一键回去。
 *
 * 存储：notes.props._origin（JSON 字符串）。后端笔记 metadata 只接受 title/tags/
 * isFavorite/props，`_` 前缀键在属性面板与标签建议中隐藏，不污染学习者的自由属性。
 * Agent 建笔记时由后端写入（canvas_executor.rs NOTE_ORIGIN_PROP_KEY），
 * 前端「存为笔记」类入口经 attachNoteOrigin 写入。
 */
import { dstu, updatedAtToVersionToken, type DstuNode } from '@/dstu';
import { requestChatSessionNavigation } from '@/features/chat/navigation/pendingChatNavigation';
import { getChatMessageListScrollHandle } from '@/features/chat/components/messageListScrollRegistry';
import { selectionAnchor } from '@/dstu/selectionAnchor';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { showMountedReviewSource as showMountedAnchorSource } from '@/platform/navigation/reviewAnchorNavigation';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import i18next from 'i18next';
import { dispatchPdfCitationNavigation, parsePdfLocatorParams } from './pdfCitationNav';

export const NOTE_ORIGIN_PROP_KEY = '_origin';
const MAX_TITLE = 80;

export type NoteOrigin =
  | { kind: 'chat'; sessionId: string; messageId?: string; title?: string }
  | { kind: 'resource'; resourceId: string; page?: number; highlightId?: string; locator?: string; anchorUri?: string; title?: string; quote?: string };

function exactSource(origin: Extract<NoteOrigin, { kind: 'resource' }>) {
  const { page, resourceId, locator, anchorUri } = origin;
  if (!anchorUri) return;
  return selectionAnchor({
    kind: page ? 'pdf' : locator?.startsWith('block:') ? 'note' : 'document',
    sourceId: resourceId,
    locator: page ? `page:${page}` : locator,
    anchorUri,
  });
}

const clip = (value: string | undefined) => (value && value.length > MAX_TITLE ? `${value.slice(0, MAX_TITLE - 1)}…` : value);

function clipResourceTitle(title: string | undefined): string | undefined {
  if (!title || title.length <= MAX_TITLE) return title;
  const chars = Array.from(title);
  if (chars.length <= MAX_TITLE) return title;
  const tail = splitFilenameForMiddleEllipsis(title)?.tail ?? '';
  return chars.slice(0, Math.max(0, MAX_TITLE - 1 - Array.from(tail).length)).join('') + '…' + tail;
}

export function serializeNoteOrigin(origin: NoteOrigin): string {
  const source = origin.kind === 'resource' ? exactSource(origin) : undefined;
  return JSON.stringify(origin.kind === 'chat'
    ? { kind: 'chat', sessionId: origin.sessionId, messageId: origin.messageId, title: clip(origin.title) }
    : {
      kind: 'resource',
      resourceId: origin.resourceId,
      page: origin.page,
      ...(origin.highlightId ? { highlightId: origin.highlightId.slice(0, 128) } : {}),
      ...(origin.locator ? { locator: source ? origin.locator : clip(origin.locator) } : {}),
      ...(source ? { anchorUri: serializeSemanticAnchor(source) } : {}),
      title: clipResourceTitle(origin.title),
      quote: origin.quote?.slice(0, 160),
    });
}

export function parseNoteOrigin(raw: unknown): NoteOrigin | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const title = typeof value.title === 'string' ? value.title : undefined;
    if (value.kind === 'chat' && typeof value.sessionId === 'string' && value.sessionId) {
      return { kind: 'chat', sessionId: value.sessionId, messageId: typeof value.messageId === 'string' ? value.messageId : undefined, title };
    }
    if (value.kind === 'resource' && typeof value.resourceId === 'string' && value.resourceId) {
      const page = typeof value.page === 'number' && Number.isInteger(value.page) && value.page > 0 ? value.page : undefined;
      const highlightId = typeof value.highlightId === 'string' && value.highlightId.trim()
        ? value.highlightId.trim().slice(0, 128)
        : undefined;
      const locator = typeof value.locator === 'string' && value.locator.trim() ? value.locator.trim() : undefined;
      const anchor = typeof value.anchorUri === 'string' && exactSource({
        kind: 'resource', resourceId: value.resourceId, page, locator, anchorUri: value.anchorUri,
      });
      return {
        kind: 'resource',
        resourceId: value.resourceId,
        page,
        ...(highlightId ? { highlightId } : {}),
        ...(locator ? { locator } : {}),
        ...(anchor ? { anchorUri: serializeSemanticAnchor(anchor) } : {}),
        title,
        quote: typeof value.quote === 'string' ? value.quote.slice(0, 160) : undefined,
      };
    }
  } catch { /* 畸形值视为无来源 */ }
  return null;
}

export function noteOriginFromNode(node: Pick<DstuNode, 'metadata'> | null | undefined): NoteOrigin | null {
  const props = (node?.metadata as { props?: Record<string, unknown> } | undefined)?.props;
  return parseNoteOrigin(props?.[NOTE_ORIGIN_PROP_KEY]);
}

/** 为已创建的笔记记录来源；合并现有 props 并带版本基线写入。失败不影响笔记本身。 */
export async function attachNoteOrigin(noteId: string, origin: NoteOrigin): Promise<boolean> {
  const path = `/${noteId}`;
  const current = await dstu.get(path);
  if (!current.ok || !current.value) return false;
  const props = { ...((current.value.metadata as { props?: Record<string, unknown> } | undefined)?.props ?? {}) };
  props[NOTE_ORIGIN_PROP_KEY] = serializeNoteOrigin(origin);
  const version = updatedAtToVersionToken(current.value.updatedAt) ?? undefined;
  const result = await dstu.setMetadata(path, { props }, version);
  return result.ok;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 回到来源：对话 → 切到聊天并滚到那条消息；资料 → 打开并精准定位到页码 / 高亮。 */
export async function navigateToNoteOrigin(
  origin: NoteOrigin,
  options?: { sourceWindowId?: string },
): Promise<void> {
  if (origin.kind === 'chat') {
    window.dispatchEvent(new CustomEvent('NAVIGATE_TO_VIEW', { detail: { view: 'chat-v2' } }));
    requestChatSessionNavigation(origin.sessionId);
    if (!origin.messageId) return;
    // 消息列表挂载并注册滚动句柄后再定位（冷启动 / 跨视图切换需要一点时间）
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const handle = getChatMessageListScrollHandle(origin.sessionId);
      if (handle) {
        await handle.scrollToMessage(origin.messageId);
        return;
      }
      await wait(100);
    }
    return;
  }
  const source = exactSource(origin);
  if (source) {
    const result = await getAppKernel().anchors.reveal(source, { splitIfClosed: true, pulse: true });
    if (result.outcome === 'revealed-in-open-pane') showMountedAnchorSource(source, 'notes-editor');
    if (result.ok) return;
  }
  if (origin.locator?.startsWith('cells:') || origin.locator?.startsWith('block:')) {
    showGlobalNotification('warning', i18next.t('notes:origin.unavailable'));
    return;
  }
  const locatorParams = parsePdfLocatorParams(origin.locator);
  dispatchPdfCitationNavigation(
    {
      sourceId: origin.resourceId,
      pageNumber: origin.page ?? locatorParams.pageNumber,
      highlightId: origin.highlightId ?? locatorParams.highlightId,
      quote: origin.quote,
      locator: origin.locator,
    },
    {
      sourceWindowId: options?.sourceWindowId,
      includeLegacyViewEvent: true,
    },
  );
}

export interface NoteCitationSourceEntry {
  /** 来源标题 */
  title?: string;
  /** 网页或其他外部链接 */
  url?: string;
  /** PDF/资源 ID（用于生成可点击 pdfref:// 溯源链接） */
  resourceId?: string;
  /** 0-based 页码（仅 PDF/分页资源有效，输出时转为 1-based） */
  pageIndex?: number;
  /** 原始资源类型（如 pdf/textbook/note/mindmap） */
  resourceType?: string;
}

const PDF_REF_RESOURCE_TYPES = new Set(['pdf', 'textbook', 'exam', 'attachment', 'file']);

function canBuildPdfBacklinkForCitation(entry: NoteCitationSourceEntry): boolean {
  if (!entry.resourceId) return false;
  if (typeof entry.pageIndex !== 'number' || !Number.isFinite(entry.pageIndex) || entry.pageIndex < 0) {
    return false;
  }
  const type = typeof entry.resourceType === 'string' ? entry.resourceType.trim().toLowerCase() : '';
  if (!type) return !entry.resourceId.startsWith('mm_') && !entry.resourceId.startsWith('note_');
  return PDF_REF_RESOURCE_TYPES.has(type);
}

/**
 * 聊天回答 → 笔记正文：保留可读的 `[N]` 引用标记，并在文末附加可追溯的引用来源清单。
 * - `[PDF@id:N]` / `[PDF@id:N-M]` → 可点击回到原页的 `pdfref://` 链接（笔记编辑器内置处理）
 * - `[知识库-N]` / `[记忆-N]` / `[搜索-N]` 等类型编号徽章 → 保留为可读脚注编号 `[k]` 并写入文末引用清单
 * - 裸数字引用 `[1]` / `[2]` → 保留原地标记，若能解析到来源则一并写入文末引用清单
 */
export function chatCitationsToNoteMarkdown(
  text: string,
  pageLabel: (page: number) => string,
  helpers: {
    buildPdfRefHref: (sourceId: string, page: number) => string;
    createCitationPattern: () => RegExp;
    resolveCitation?: (typeText: string, index: number) => NoteCitationSourceEntry | null | undefined;
    referencesHeading?: string;
  },
): string {
  const pdf = /\[PDF@([a-zA-Z0-9_-]+):\s*(\d+)(?:[-,]\d+)*\]/gi;
  const codePlaceholders: string[] = [];
  const maskCode = (input: string): string =>
    input.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
      codePlaceholders.push(match);
      return `\u0000CODE_${codePlaceholders.length - 1}\u0000`;
    });
  const restoreCode = (input: string): string =>
    // eslint-disable-next-line no-control-regex
    input.replace(/\u0000CODE_(\d+)\u0000/g, (_m, idx) => codePlaceholders[Number(idx)] ?? '');

  // 记录引用清单（按首次出现顺序去重）
  const orderedRefs: Array<{
    displayNum: number;
    label: string;
    entry?: NoteCitationSourceEntry | null;
  }> = [];
  const refByKey = new Map<string, number>();

  const registerRef = (
    key: string,
    preferredNum: number,
    fallbackLabel: string,
    entry?: NoteCitationSourceEntry | null,
  ): number => {
    const existing = refByKey.get(key);
    if (existing !== undefined) return existing;
    const usedNums = new Set(orderedRefs.map((item) => item.displayNum));
    let displayNum = preferredNum;
    if (!Number.isInteger(displayNum) || displayNum <= 0 || usedNums.has(displayNum)) {
      displayNum = orderedRefs.length + 1;
      while (usedNums.has(displayNum)) displayNum += 1;
    }
    refByKey.set(key, displayNum);
    orderedRefs.push({ displayNum, label: fallbackLabel, entry });
    return displayNum;
  };

  let body = maskCode(text)
    .replace(
      pdf,
      (_m, sourceId: string, page: string) =>
        `[${pageLabel(Number(page))}](${helpers.buildPdfRefHref(sourceId, Number(page))})`,
    )
    .replace(helpers.createCitationPattern(), (fullMatch, typeText?: string, rawIndex?: string) => {
      const parsedIndex = Number(rawIndex);
      if (!typeText || !Number.isInteger(parsedIndex) || parsedIndex <= 0) {
        return fullMatch;
      }
      const normalizedType = typeText.trim().toLowerCase();
      const entry = helpers.resolveCitation?.(typeText, parsedIndex);
      const displayNum = registerRef(
        `${normalizedType}:${parsedIndex}`,
        parsedIndex,
        `${typeText.trim()}-${parsedIndex}`,
        entry,
      );
      return `[${displayNum}]`;
    });

  // 同时识别正文中的裸数字引用 [1] / [2]（排除 Markdown 链接 [1](...)、引用定义 [1]: 与代码）
  if (helpers.resolveCitation) {
    const bareNumericRe = /(?<!\[)\[(\d{1,3})\](?![([:])/g;
    body = body.replace(bareNumericRe, (fullMatch, rawIndex: string) => {
      const parsedIndex = Number(rawIndex);
      if (!Number.isInteger(parsedIndex) || parsedIndex <= 0) return fullMatch;
      // 若已经被 typed citation 注册为同编号，直接复用
      if (orderedRefs.some((item) => item.displayNum === parsedIndex)) {
        return fullMatch;
      }
      const entry = helpers.resolveCitation?.('', parsedIndex);
      if (!entry) return fullMatch;
      const displayNum = registerRef(`bare:${parsedIndex}`, parsedIndex, `${parsedIndex}`, entry);
      return `[${displayNum}]`;
    });
  }

  body = restoreCode(body).replace(/[ \t]+([，。；、,.;!?！？])/g, '$1');

  if (orderedRefs.length === 0) {
    return body;
  }

  const refLines = orderedRefs
    .slice()
    .sort((a, b) => a.displayNum - b.displayNum)
    .map(({ displayNum, label, entry }) => {
      const title = entry?.title?.trim() || label;
      const parts: string[] = [];
      if (entry?.url && /^https?:\/\//i.test(entry.url.trim())) {
        parts.push(`[${title}](${entry.url.trim()})`);
      } else {
        parts.push(title);
      }
      if (entry && canBuildPdfBacklinkForCitation(entry)) {
        const pageNum = (entry.pageIndex as number) + 1;
        parts.push(`[${pageLabel(pageNum)}](${helpers.buildPdfRefHref(entry.resourceId!, pageNum)})`);
      }
      return `- [${displayNum}] ${parts.join(' · ')}`;
    });

  const heading = helpers.referencesHeading?.trim() || '参考来源';
  return `${body.trimEnd()}\n\n---\n\n### ${heading}\n\n${refLines.join('\n')}`;
}

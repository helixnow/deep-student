/**
 * ACR note Driver — R1-12 / R2-03
 *
 * 流式 note_insert（词级分批 + AI 光标 decoration）+ dirty/hot 破坏类走 canvas:ai-edit-request 建议模式。
 * registerNoteEditor / unregisterNoteEditor / getNoteEditor 供 NoteContentView（R1-13）挂载。
 *
 * R2-03：批次间经 agentHighlight caret 重映射（用户他处打字）；clean 破坏类直写 setMarkdown；
 * dirty+replace/set → suggestion → AIDiffPanel。
 * R3-01：probe hot（captureSelection）+ 追加类 waitWhileNoteHot 暂停等待。
 *
 * 设计：docs/dev/acr/DESIGN.md §5.2 / ROUND1 R1-12 / ROUND2 R2-03
 * 锚点对齐 R1-03：{ heading?, position: 'end'|'afterHeading' }
 */
import i18n from '@/i18n';
import { dispatchTypedEvent } from '@/events';
import { boundedRegexReplace } from '@/utils/boundedRegexReplace';
import type { CrepeEditorApi, FullDocumentSnapshot } from '@/components/crepe/types';
import type {
  AgentHighlightMeta,
  AgentHighlightState,
} from '@/components/crepe/plugins/agentHighlight';
import { isContentDirty } from '@/features/workbench/apps/content/contentDirtyRegistry';
import { useWindowStore } from '../../core/windowStore';
import { withUserPatch } from '../userPatch';
// ACR 4.0（A8 收敛）：markSuggestionReviewing 已在 presenceStore（A1）真实落地，
// 并行开发期的存在性守卫简化为直接 import；异常降级语义保留（见下方 Guarded 包装）。
import { markSuggestionReviewing } from '../presenceStore';
import type {
  AcrProbeState,
  AcrReceipt,
  AcrRunContext,
  AcrTarget,
  AgentOp,
  CollabDriver,
  PacingProfile,
  StageManagerApi,
} from '../types';

/**
 * 用户可见文案（回执 done/undone/message 渲染在聊天工作台卡片，reportProgress 与
 * reviewing label 渲染在 AgentStrip）：workbench:agent.drivers.note.*，调用时解析以跟随
 * 语言切换；defaultValue 保留 zh-CN 原文。
 */
function tNote(key: string, defaultValue: string, vars?: Record<string, string | number>): string {
  return i18n.t(`workbench:agent.drivers.note.${key}`, { defaultValue, ...vars });
}

function joinSteps(steps: string[]): string {
  return steps.join(tNote('listSeparator', '；'));
}

type NoteEditorRegistration = {
  api: CrepeEditorApi;
  windowId?: string;
};

type NoteEditorReadyListener = {
  windowId?: string;
  callback: (api: CrepeEditorApi) => void;
};

const editors = new Map<string, NoteEditorRegistration[]>();
const editorReadyListeners = new Map<string, Set<NoteEditorReadyListener>>();

/** 活跃 run 的中止旗标 */
const abortFlags = new Map<string, boolean>();

/** fadeRun 后 clearAll 定时器（按 runId） */
const fadeTimers = new Map<string, ReturnType<typeof setTimeout>>();

const FADE_CLEAR_MS = 3000;

export function registerNoteEditor(
  resourceId: string,
  api: CrepeEditorApi,
  windowId?: string,
): void {
  const current = editors.get(resourceId) ?? [];
  const next = current.filter((entry) => entry.windowId !== windowId && entry.api !== api);
  next.push({ api, windowId });
  editors.set(resourceId, next);
  const listeners = editorReadyListeners.get(resourceId);
  if (listeners) {
    for (const listener of [...listeners]) {
      if (listener.windowId && listener.windowId !== windowId) continue;
      listeners.delete(listener);
      listener.callback(api);
    }
    if (listeners.size === 0) editorReadyListeners.delete(resourceId);
  }
}

export function unregisterNoteEditor(
  resourceId: string,
  api?: CrepeEditorApi,
  windowId?: string,
): void {
  const current = editors.get(resourceId);
  if (!current) return;
  const next = current.filter((entry) => {
    if (windowId !== undefined && entry.windowId !== windowId) return true;
    if (api !== undefined && entry.api !== api) return true;
    return false;
  });
  if (next.length > 0) editors.set(resourceId, next);
  else editors.delete(resourceId);
}

export function getNoteEditor(resourceId: string, windowId?: string): CrepeEditorApi | undefined {
  const current = editors.get(resourceId);
  if (!current || current.length === 0) return undefined;
  if (windowId !== undefined) {
    for (let index = current.length - 1; index >= 0; index -= 1) {
      if (current[index]?.windowId === windowId) return current[index]?.api;
    }
    // A8 集成修复：严格窗口匹配落空时，回落到「未声明宿主窗口」的注册实例
    // （legacy/独立挂载路径不带 windowId）。绑定到**其它**窗口的实例仍不返回，
    // 保持多窗定向不漂移（见 noteDriver.test「严格按窗口取编辑器」）。
    for (let index = current.length - 1; index >= 0; index -= 1) {
      if (current[index]?.windowId === undefined) return current[index]?.api;
    }
    return undefined;
  }
  return current[current.length - 1]?.api;
}

/** Wait for a resource editor without polling. The callback may run synchronously. */
export function subscribeNoteEditorReady(
  resourceId: string,
  callback: (api: CrepeEditorApi) => void,
  windowId?: string,
): () => void {
  const ready = getNoteEditor(resourceId, windowId);
  if (ready) {
    callback(ready);
    return () => undefined;
  }
  const listeners = editorReadyListeners.get(resourceId) ?? new Set();
  const listener = { callback, windowId };
  listeners.add(listener);
  editorReadyListeners.set(resourceId, listeners);
  return () => {
    const current = editorReadyListeners.get(resourceId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) editorReadyListeners.delete(resourceId);
  };
}

/**
 * 读取指定窗口在 Workbench 焦点栈中的顺位（未挂载或不在栈中返回 -1）。
 * 由 workbench 内部子模块直接读取 windowStore，避免外层模块静态引入 workbench barrel。
 */
export function getNoteWindowFocusRank(windowId?: string): number {
  if (!windowId) return -1;
  try {
    return useWindowStore.getState().focusStack.indexOf(windowId);
  } catch {
    return -1;
  }
}

/** R1-03 / DESIGN §5.2 锚点形状 */
export interface NoteAnchor {
  heading?: string;
  /** 兼容 R1-03 可能带的 section 字段（等同 heading） */
  section?: string;
  position?: 'end' | 'sectionEnd' | 'afterHeading' | 'offset';
  offset?: number;
}

export interface NoteInsertPayload {
  content?: string;
  text?: string;
}

/**
 * 按词/标点切批：每批长度落在 [min, max]，优先在空白/标点处断开。
 * 导出供单测。
 */
export function splitTextIntoBatches(
  text: string,
  min: number,
  max: number,
): string[] {
  if (!text) return [];
  const batchMin = Math.max(1, Math.min(min, max));
  const batchMax = Math.max(batchMin, max);
  if (batchMin >= 9999 || text.length <= batchMax) {
    return [text];
  }

  const batches: string[] = [];
  let i = 0;
  while (i < text.length) {
    const remaining = text.length - i;
    if (remaining <= batchMax) {
      batches.push(text.slice(i));
      break;
    }
    const windowEnd = Math.min(i + batchMax, text.length);
    const window = text.slice(i, windowEnd);
    // 在 [batchMin, batchMax] 内找最佳断点（空白/标点优先，靠后）
    let breakAt = -1;
    for (let j = window.length - 1; j >= batchMin - 1; j--) {
      const ch = window[j]!;
      if (/\s/.test(ch) || /[，。！？；：、,.!?;:，]/.test(ch) || /[\u3000-\u303F]/.test(ch)) {
        breakAt = j + 1;
        break;
      }
    }
    if (breakAt < batchMin) {
      breakAt = batchMax;
    }
    batches.push(text.slice(i, i + breakAt));
    i += breakAt;
  }
  return batches;
}

/**
 * 把 Markdown 切成可逐块流式演出的顶层片段（R2-03 增补）。
 *
 * 结构必须保真：代码围栏、表格、列表（含宽松列表的空行）、引用块、多行公式
 * 各自保持原子，避免分段插入改变解析结果；标题、水平线、段落按块切分。
 * 片段之间按块边界顺序插入（agentInsertMarkdown），等价于整段一次性解析。
 * 导出供单测。
 */
export function splitMarkdownIntoSegments(markdown: string): string[] {
  if (!markdown.trim()) return [];
  const lines = markdown.split('\n');
  const segments: string[] = [];

  const isBlank = (line: string): boolean => line.trim() === '';
  const fenceMarker = (line: string): string | null => {
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    return match ? match[1]! : null;
  };
  const isListLine = (line: string): boolean =>
    /^\s{0,3}(?:[-+*]|\d{1,9}[.)])\s/.test(line);
  const isIndentedContinuation = (line: string): boolean =>
    /^(?: {2,}|\t)/.test(line);
  const isTableLine = (line: string): boolean => /^\s{0,3}\|/.test(line);
  const isQuoteLine = (line: string): boolean => /^\s{0,3}>/.test(line);
  const isHeading = (line: string): boolean => /^\s{0,3}#{1,6}\s/.test(line);
  const isThematicBreak = (line: string): boolean =>
    /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line);
  const isMathFenceLine = (line: string): boolean => /^\s{0,3}\$\$/.test(line);
  const startsBlock = (line: string): boolean =>
    fenceMarker(line) !== null
    || isHeading(line)
    || isListLine(line)
    || isTableLine(line)
    || isQuoteLine(line)
    || isMathFenceLine(line);

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    const start = i;
    const fence = fenceMarker(line);
    if (fence) {
      i += 1;
      const closer = fence[0]!;
      while (i < lines.length && !new RegExp(`^\\s{0,3}\\${closer}{3,}\\s*$`).test(lines[i]!)) {
        i += 1;
      }
      if (i < lines.length) i += 1;
    } else if (isMathFenceLine(line) && !/^\s{0,3}\$\$.*\$\$\s*$/.test(line)) {
      i += 1;
      while (i < lines.length && !/\$\$\s*$/.test(lines[i]!)) i += 1;
      if (i < lines.length) i += 1;
    } else if (isHeading(line) || isThematicBreak(line)) {
      i += 1;
    } else if (isListLine(line)) {
      i += 1;
      while (i < lines.length) {
        const next = lines[i]!;
        if (isListLine(next) || isIndentedContinuation(next)) {
          i += 1;
          continue;
        }
        if (isBlank(next)) {
          // 宽松列表：空行后仍是列表项/缩进续行则属于同一列表
          let j = i + 1;
          while (j < lines.length && isBlank(lines[j]!)) j += 1;
          if (j < lines.length
            && (isListLine(lines[j]!) || isIndentedContinuation(lines[j]!))) {
            i = j;
            continue;
          }
        }
        break;
      }
    } else if (isTableLine(line)) {
      i += 1;
      while (i < lines.length && isTableLine(lines[i]!)) i += 1;
    } else if (isQuoteLine(line)) {
      i += 1;
      // 懒续行：引用块内非空的普通行仍属于引用
      while (i < lines.length && !isBlank(lines[i]!)
        && (isQuoteLine(lines[i]!) || !startsBlock(lines[i]!))) {
        i += 1;
      }
    } else {
      // 段落：直到空行或下一个明确的块起始（setext 下划线随段落吸收）
      i += 1;
      while (i < lines.length && !isBlank(lines[i]!) && !startsBlock(lines[i]!)) {
        i += 1;
      }
    }
    const segment = lines.slice(start, i).join('\n').replace(/[\s\n]+$/, '');
    if (segment.trim()) segments.push(segment);
  }
  return segments;
}

/**
 * 多行或含 Markdown 标记的内容必须走结构化解析插入。
 * ProseMirror insertText 只适用于单行纯文本，否则会把 Markdown 语法当字面量。
 */
export function requiresStructuredMarkdownInsertion(text: string): boolean {
  if (text.includes('\n')) return true;

  // 单行 Markdown 同样可能表示完整块结构，不能因没有换行就退化成 insertText。
  if (/^\s{0,3}(?:#{1,6}\s+|>\s?|[-+*]\s+|\d+[.)]\s+|```|~~~)/.test(text)) {
    return true;
  }

  return (
    /(?:\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|`[^`]+`)/.test(text)
    || /(?:\*[^*]+\*|_[^_]+_)/.test(text)
    || /!?\[[^\]]+\]\([^\s)]+(?:\s+"[^"]*")?\)/.test(text)
    || /\$[^$\n]+\$/.test(text)
  );
}

function stripAtxClosingHashes(text: string): string {
  const trimmed = text.replace(/[\t ]+$/, '');
  const stripped = trimmed.replace(/#+$/, '');
  if (stripped.length !== trimmed.length) {
    const beforeHashes = stripped.replace(/[\t ]+$/, '');
    if (beforeHashes.length < stripped.length && beforeHashes !== '') return beforeHashes;
  }
  return trimmed;
}

function parseHeadingLineLevel(line: string): number | null {
  const trimmed = line.trim();
  const level = /^#+/.exec(trimmed)?.[0].length ?? 0;
  if (level > 0 && level <= 6 && (trimmed.length === level || trimmed[level] === ' ')) return level;
  return null;
}

export interface MarkdownSectionSlice {
  headingStart: number;
  bodyStart: number;
  end: number;
  level: number;
  nextHeadingText: string | null;
}

/**
 * 解析章节在完整 Markdown 中的字符区间（自动跳过 ``` / ~~~ 代码围栏内的伪标题）。
 */
export function resolveMarkdownSectionSlice(
  content: string,
  sectionQuery: string,
): MarkdownSectionSlice | null {
  const query = sectionQuery.trim();
  if (!query) return null;
  const queryHashes = /^#+/.exec(query)?.[0].length ?? 0;
  const wantLevel = queryHashes > 0 && queryHashes <= 6 ? queryHashes : null;
  const wantText = (wantLevel === null ? query : query.slice(wantLevel).trim()).toLowerCase();
  if (!wantText) return null;

  let fence: string | null = null;
  let headingStart = -1;
  let bodyStart = -1;
  let sectionLevel = 0;
  let pos = 0;

  while (pos <= content.length) {
    const nl = content.indexOf('\n', pos);
    const lineEnd = nl === -1 ? content.length : nl;
    const rawLine = nl !== -1 && lineEnd > pos && content[lineEnd - 1] === '\r'
      ? content.slice(pos, lineEnd - 1)
      : content.slice(pos, lineEnd);
    const nextLineStart = nl === -1 ? content.length : nl + 1;

    const prefix = rawLine.replace(/^[\t ]+/, '');
    const marker = prefix.startsWith('```') ? '```' : prefix.startsWith('~~~') ? '~~~' : null;
    if (marker !== null) {
      if (fence === marker) fence = null;
      else if (fence === null) fence = marker;
    } else if (fence === null) {
      const trimmed = rawLine.trim();
      const level = parseHeadingLineLevel(trimmed);
      if (level !== null) {
        const cleanTitle = stripAtxClosingHashes(trimmed.slice(level).trim());
        if (headingStart >= 0) {
          if (level <= sectionLevel) {
            return {
              headingStart,
              bodyStart,
              end: pos,
              level: sectionLevel,
              nextHeadingText: cleanTitle,
            };
          }
        } else if (wantLevel === null || wantLevel === level) {
          if (cleanTitle.toLowerCase() === wantText || trimmed.toLowerCase() === query.toLowerCase()) {
            headingStart = pos;
            bodyStart = nextLineStart;
            sectionLevel = level;
          }
        }
      }
    }

    if (nl === -1) break;
    pos = nextLineStart;
  }

  if (headingStart < 0) return null;
  return { headingStart, bodyStart, end: content.length, level: sectionLevel, nextHeadingText: null };
}

function resolveSectionEndPosFromCrepe(
  api: Pick<CrepeEditorApi, 'getDocEndPos' | 'resolveHeadingPos'> & Partial<Pick<CrepeEditorApi, 'getCrepe' | 'getFullDocument' | 'getFullMarkdown' | 'getMarkdown'>>,
  heading: string,
): number | null {
  const query = heading.trim();
  if (!query) return null;
  const queryHashes = /^#+/.exec(query)?.[0].length ?? 0;
  const wantLevel = queryHashes > 0 && queryHashes <= 6 ? queryHashes : null;
  const searchText = (wantLevel === null ? query : query.slice(wantLevel).trim()).toLowerCase();
  if (!searchText) return null;

  try {
    const crepe = api.getCrepe?.() as {
      editor?: { ctx?: { get?: (key: string) => unknown } };
    } | null | undefined;
    const view = crepe?.editor?.ctx?.get?.('editorView') as {
      isDestroyed?: boolean;
      state?: {
        doc?: {
          content?: { size?: number };
          forEach?: (cb: (node: { type?: { name?: string }; attrs?: { level?: number }; textContent?: string }, offset: number) => void) => void;
        };
      };
    } | null | undefined;
    const doc = !view?.isDestroyed ? view?.state?.doc : undefined;
    if (doc && typeof doc.forEach === 'function' && typeof doc.content?.size === 'number') {
      const topHeadings: Array<{ offset: number; level: number; text: string }> = [];
      doc.forEach((node, offset) => {
        if (node?.type?.name === 'heading') {
          topHeadings.push({
            offset,
            level: Number(node.attrs?.level ?? 1),
            text: (node.textContent ?? '').toLowerCase().trim(),
          });
        }
      });
      let matchedIndex = -1;
      let bestScore = 0;
      for (let idx = 0; idx < topHeadings.length; idx += 1) {
        const entry = topHeadings[idx]!;
        if (wantLevel !== null && entry.level !== wantLevel) continue;
        if (entry.text === searchText) {
          matchedIndex = idx;
          break;
        }
        let score = 0;
        if (entry.text.includes(searchText)) {
          score = searchText.length / Math.max(entry.text.length, 1);
        } else if (entry.text && searchText.includes(entry.text)) {
          score = (entry.text.length / searchText.length) * 0.8;
        }
        if (score > bestScore) {
          bestScore = score;
          matchedIndex = idx;
        }
      }
      if (matchedIndex < 0) return null;
      const targetLevel = topHeadings[matchedIndex]!.level;
      for (let idx = matchedIndex + 1; idx < topHeadings.length; idx += 1) {
        if (topHeadings[idx]!.level <= targetLevel) {
          return Math.min(topHeadings[idx]!.offset, doc.content.size);
        }
      }
      return doc.content.size;
    }
  } catch {
    // 回落到基于完整 Markdown 与 resolveHeadingPos 的定位
  }

  const markdown = api.getFullDocument?.()?.markdown
    ?? api.getFullMarkdown?.()
    ?? api.getMarkdown?.();
  if (typeof markdown === 'string' && markdown.length > 0) {
    const slice = resolveMarkdownSectionSlice(markdown, query);
    if (!slice) return null;
    if (slice.nextHeadingText === null) {
      return api.getDocEndPos();
    }
    return Math.max(0, Math.min(slice.end, api.getDocEndPos()));
  }

  return api.resolveHeadingPos(searchText);
}

/**
 * 解析锚点 → 文档插入位置。
 * end → getDocEndPos；sectionEnd → 该章节末尾（下一同级/上级标题前）；afterHeading → resolveHeadingPos；失败返回 null。
 */
export function resolveNoteAnchorPos(
  api: Pick<CrepeEditorApi, 'getDocEndPos' | 'resolveHeadingPos'> & Partial<Pick<CrepeEditorApi, 'getCrepe' | 'getFullDocument' | 'getFullMarkdown' | 'getMarkdown'>>,
  anchor: NoteAnchor | null | undefined,
): number | null {
  const position = anchor?.position ?? 'end';
  const heading = (anchor?.heading ?? anchor?.section ?? '').trim();

  if (position === 'afterHeading') {
    if (!heading) return null;
    return api.resolveHeadingPos(heading);
  }

  if (position === 'sectionEnd') {
    if (!heading) return null;
    return resolveSectionEndPosFromCrepe(api, heading);
  }

  if (position === 'offset' && typeof anchor?.offset === 'number') {
    const end = api.getDocEndPos();
    return Math.max(0, Math.min(anchor.offset, end));
  }

  // end（默认）或带 heading 但 position=end：仍落文档末尾
  return api.getDocEndPos();
}

function parseAnchor(raw: unknown): NoteAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const out: NoteAnchor = {};
  if (typeof o.heading === 'string') out.heading = o.heading;
  if (typeof o.section === 'string') out.section = o.section;
  if (
    o.position === 'end'
    || o.position === 'sectionEnd'
    || o.position === 'afterHeading'
    || o.position === 'offset'
  ) {
    out.position = o.position;
  }
  if (typeof o.offset === 'number') out.offset = o.offset;
  return out;
}

function extractInsertText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const o = payload as NoteInsertPayload;
  if (typeof o.content === 'string') return o.content;
  if (typeof o.text === 'string') return o.text;
  return '';
}

function emptyReceipt(
  partial: Partial<AcrReceipt> & Pick<AcrReceipt, 'status' | 'mode'>,
): AcrReceipt {
  return {
    applied: 0,
    totalOps: 0,
    entityIds: [],
    done: [],
    undone: [],
    ...partial,
  };
}

function clearFadeTimer(runId: string): void {
  const t = fadeTimers.get(runId);
  if (t != null) {
    clearTimeout(t);
    fadeTimers.delete(runId);
  }
}

function scheduleFadeClear(runId: string, api: CrepeEditorApi): void {
  clearFadeTimer(runId);
  const timer = setTimeout(() => {
    fadeTimers.delete(runId);
    try {
      api.agentSignal({ type: 'clearAll' });
    } catch {
      /* editor 可能已卸载 */
    }
  }, FADE_CLEAR_MS);
  fadeTimers.set(runId, timer);
}

type SuggestionDisposition = { accepted: true } | { accepted: false; reason: string };

/**
 * ACR 4.0 reviewing presence 接线（A8 收敛后）：
 * markSuggestionReviewing 已由 A1 在 presenceStore 落地，改为直接调用；
 * 保留 try/catch 静默降级——presence 标记失败不应让建议流程本身失败
 * （无 windowId 时同样跳过：presence 以窗口为键）。
 */
export function markSuggestionReviewingGuarded(
  windowId: string | null | undefined,
  runId: string,
  label: string,
): (() => void) | null {
  if (!windowId) return null;
  try {
    return markSuggestionReviewing(windowId, runId, label) ?? null;
  } catch {
    return null;
  }
}

function dispatchSuggestionEvent(detail: {
  requestId: string;
  noteId: string;
  targetWindowId?: string;
  operation: 'append' | 'replace' | 'set';
  content?: string;
  search?: string;
  replace?: string;
  isRegex?: boolean;
  section?: string;
  replaceAll?: boolean;
  /** ACR 4.0：建议被 Accept/Reject/关闭后由认领方回调（清 reviewing presence） */
  onSettled?: () => void;
}): SuggestionDisposition {
  if (typeof window === 'undefined') {
    return { accepted: false, reason: tNote('noSuggestionPanel', '当前环境没有可用的建议面板') };
  }
  let disposition: SuggestionDisposition = {
    accepted: false,
    reason: tNote('noSuggestionClaimer', '没有匹配的笔记编辑器认领建议'),
  };
  dispatchTypedEvent('canvas:ai-edit-request', {
    ...detail,
    onLocalDisposition: (next: SuggestionDisposition) => {
      disposition = next;
    },
  });
  return disposition;
}

/** 从 agentHighlight 插件读取当前 caret / 插入区间（供批次重映射与账本） */
export function readAgentHighlightState(
  api: Pick<CrepeEditorApi, 'getCrepe' | 'getAgentHighlightState'>,
): AgentHighlightState | null {
  try {
    // The mounted editor owns Milkdown/ProseMirror. ACR registration/probing
    // must not import that runtime before any note is opened.
    return api.getAgentHighlightState?.() ?? null;
  } catch {
    return null;
  }
}

function countLiteralOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

/**
 * 计算破坏类编辑的提议正文（与 useAIEditState.computeProposedContent 对齐，并支持 section 与 replaceAll）。
 * 导出供单测。
 */
export function computeDestructiveMarkdown(
  original: string,
  op: Pick<AgentOp, 'kind' | 'payload' | 'anchor'>,
): { content: string; error?: string } {
  if (op.kind === 'note_set') {
    const payload = (op.payload ?? {}) as { content?: string };
    if (typeof payload.content !== 'string') {
      return { content: original, error: tNote('missingSetContent', '缺少替换正文，原文未改动') };
    }
    return { content: payload.content };
  }

  if (op.kind === 'note_replace') {
    const payload = (op.payload ?? {}) as {
      search?: string;
      replace?: string;
      isRegex?: boolean;
      section?: string;
      replaceAll?: boolean;
    };
    const searchPattern = payload.search ?? '';
    const replaceWith = payload.replace ?? '';
    if (typeof searchPattern !== 'string' || typeof replaceWith !== 'string') {
      return { content: original, error: tNote('invalidReplacement', '查找与替换内容必须是文本') };
    }
    if (!searchPattern) {
      return { content: original, error: i18n.t('forms:note_driver.empty_search_pattern') };
    }

    const anchor = parseAnchor(op.anchor);
    const rawSection = typeof payload.section === 'string'
      ? payload.section
      : (anchor?.heading ?? anchor?.section ?? '');
    const section = rawSection.trim();
    const replaceAll = typeof payload.replaceAll === 'boolean' ? payload.replaceAll : true;
    const maxOutputBytes = 1024 * 1024;

    let sliceStart = 0;
    let sliceEnd = original.length;
    let headingStart = 0;
    if (section) {
      const resolved = resolveMarkdownSectionSlice(original, section);
      if (!resolved) {
        return {
          content: original,
          error: i18n.t('notes:aiDiff.errors.section_not_found', {
            defaultValue: `未找到章节: ${section}`,
            section,
          }),
        };
      }
      headingStart = resolved.headingStart;
      sliceStart = resolved.bodyStart;
      sliceEnd = resolved.end;
    }

    const executeOnRange = (start: number, end: number): { ok: true; next: string } | { ok: false; reason: 'no_match' | 'error'; error?: string } => {
      const targetSlice = original.slice(start, end);
      const outerBytes = new TextEncoder().encode(original.slice(0, start)).byteLength
        + new TextEncoder().encode(original.slice(end)).byteLength;
      const sliceBudget = Math.max(1, maxOutputBytes - outerBytes);

      if (payload.isRegex) {
        const outcome = boundedRegexReplace(
          targetSlice,
          searchPattern,
          replaceWith,
          sliceBudget,
        );
        if (outcome.ok === false) {
          if (outcome.reason === 'invalid_regex') {
            return {
              ok: false,
              reason: 'error',
              error: i18n.t('forms:note_driver.invalid_regex', {
                message: outcome.message ?? i18n.t('forms:note_driver.regex_syntax_error'),
              }),
            };
          }
          if (outcome.reason === 'output_too_large') {
            return {
              ok: false,
              reason: 'error',
              error: i18n.t('notes:aiDiff.errors.output_too_large', {
                defaultValue: `建议后的笔记超过 ${maxOutputBytes} 字节上限`,
                maxBytes: maxOutputBytes,
              }),
            };
          }
          return { ok: false, reason: 'no_match' };
        }
        if (!replaceAll && outcome.replaceCount > 1) {
          return {
            ok: false,
            reason: 'error',
            error: i18n.t('notes:aiDiff.errors.ambiguous_replace', {
              defaultValue: `找到 ${outcome.replaceCount} 处匹配项；replace_all=false 时要求目标唯一定位，请补充上下文或指定 section`,
              count: outcome.replaceCount,
            }),
          };
        }
        return {
          ok: true,
          next: original.slice(0, start) + outcome.content + original.slice(end),
        };
      }

      const count = countLiteralOccurrences(targetSlice, searchPattern);
      if (count === 0) {
        return { ok: false, reason: 'no_match' };
      }
      if (!replaceAll && count > 1) {
        return {
          ok: false,
          reason: 'error',
          error: i18n.t('notes:aiDiff.errors.ambiguous_replace', {
            defaultValue: `找到 ${count} 处匹配项；replace_all=false 时要求目标唯一定位，请补充上下文或指定 section`,
            count,
          }),
        };
      }
      const replacedSlice = !replaceAll
        ? (() => {
            const firstIdx = targetSlice.indexOf(searchPattern);
            return targetSlice.slice(0, firstIdx) + replaceWith + targetSlice.slice(firstIdx + searchPattern.length);
          })()
        : targetSlice.split(searchPattern).join(replaceWith);
      const next = original.slice(0, start) + replacedSlice + original.slice(end);
      if (new TextEncoder().encode(next).byteLength > maxOutputBytes) {
        return {
          ok: false,
          reason: 'error',
          error: i18n.t('notes:aiDiff.errors.output_too_large', {
            defaultValue: `建议后的笔记超过 ${maxOutputBytes} 字节上限`,
            maxBytes: maxOutputBytes,
          }),
        };
      }
      return { ok: true, next };
    };

    let res = executeOnRange(sliceStart, sliceEnd);
    if (res.ok === false && res.reason === 'no_match' && section && searchPattern.trimStart().startsWith('#')) {
      res = executeOnRange(headingStart, sliceEnd);
    }
    if (res.ok === false) {
      return {
        content: original,
        error: res.reason === 'no_match'
          ? i18n.t('forms:note_driver.replacement_not_found')
          : (res.error ?? i18n.t('forms:note_driver.replacement_not_found')),
      };
    }
    return { content: res.next };
  }

  return {
    content: original,
    error: i18n.t('forms:note_driver.unsupported_destructive_op', { kind: op.kind }),
  };
}

/** 持焦且最近有输入（或正在 IME 组合）才算 hot：光标停在笔记里但人已离开不再阻塞 Agent */
export const NOTE_HOT_INPUT_WINDOW_MS = 3000;

export function isNoteEditorHot(api: Pick<CrepeEditorApi, 'hasFocus' | 'getUserActivity'>, now: number = Date.now()): boolean {
  try {
    const activity = api.getUserActivity?.();
    if (activity?.composing) return true;
    const focused = api.hasFocus?.() === true;
    // 宿主未提供活动信号时保持旧语义（持焦即 hot）
    if (!activity) return focused;
    return focused && now - activity.lastInputAt < NOTE_HOT_INPUT_WINDOW_MS;
  } catch {
    return false;
  }
}

export function shouldUseSuggestionMode(
  resourceId: string,
  api?: CrepeEditorApi,
  currentMarkdown?: string,
): boolean {
  if (isContentDirty('note', resourceId)) return true;
  if (api && isNoteEditorHot(api)) return true;
  const body = currentMarkdown ?? (api ? readCompleteMarkdown(api) : '');
  return body.trim().length > 0;
}

/** S-SUG-04：hot 等待时的 pause/resume 钩子（registerNoteDriver 绑定，避免循环依赖） */
export type NoteHotPauseHooks = {
  pauseRun: (runId: string) => void;
  resumeRun: (runId: string) => void;
};

let noteHotPauseHooks: NoteHotPauseHooks | null = null;

/** 测试 / registerNoteDriver 注入；传 null 清除 */
export function bindNoteHotPauseHooks(hooks: NoteHotPauseHooks | null): void {
  noteHotPauseHooks = hooks;
}

/**
 * S-SUG-04：追加类 op 遇 hot → 显式暂停，轮询至编辑器失焦后 resume。
 */
async function waitWhileNoteHot(
  run: AcrRunContext,
  api: CrepeEditorApi,
  resourceId: string,
  step: number,
  totalOps: number,
): Promise<'resume' | 'abort'> {
  if (!isNoteEditorHot(api)) return 'resume';

  let hooks = noteHotPauseHooks;
  if (!hooks) {
    const { stageManager } = await import('../stageManager');
    const sm = stageManager as typeof stageManager & {
      resumeRun?: (runId: string) => void;
    };
    hooks = {
      pauseRun: (id) => sm.pauseRun(id),
      resumeRun: (id) => {
        sm.resumeRun?.(id);
      },
    };
  }

  hooks.pauseRun(run.runId);
  run.reportProgress(
    step,
    totalOps,
    i18n.t('forms:note_driver.paused_user_editing', '已暂停：你正在编辑此笔记，停下输入后继续'),
    resourceId,
  );

  for (;;) {
    if (abortFlags.get(run.runId)) return 'abort';

    const decision = await Promise.race([
      run.checkPaused(),
      new Promise<'poll'>((resolve) => setTimeout(() => resolve('poll'), 200)),
    ]);

    if (decision === 'abort') return 'abort';

    if (!isNoteEditorHot(api)) {
      hooks.resumeRun(run.runId);
      return 'resume';
    }

    // 仍 hot：保持 pausedByUser；若误续放则重新 pause，并强制等一轮防忙等
    if (decision === 'resume') {
      hooks.pauseRun(run.runId);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/**
 * 批次间重映射插入点：用户在他处打字时，agentHighlight 已 map caret；
 * 优先读插件 caret，否则回退到调用方传入的 pos。
 * 导出供并发交错单测。
 */
export function remapInsertPos(
  api: Pick<CrepeEditorApi, 'getCrepe' | 'getDocEndPos' | 'getAgentHighlightState'>,
  fallbackPos: number,
): number {
  const hl = readAgentHighlightState(api);
  const end = api.getDocEndPos();
  if (hl?.caretPos != null) {
    return Math.max(0, Math.min(hl.caretPos, end));
  }
  return Math.max(0, Math.min(fallbackPos, end));
}

function readCompleteMarkdown(api: CrepeEditorApi): string {
  if (api.getFullDocument) return api.getFullDocument().markdown;
  if (api.isDocumentWindowed?.() && !api.getFullMarkdown) {
    throw new Error(tNote('fullReadUnsupported', '长笔记编辑器暂不支持一次性读取全文'));
  }
  return api.getFullMarkdown?.() ?? api.getMarkdown();
}

async function flushRequired(api: CrepeEditorApi): Promise<void> {
  if (!api.flushPendingSave) {
    throw new Error(tNote('saveConfirmUnsupported', '编辑器未提供持久化确认能力'));
  }
  await api.flushPendingSave();
}

async function replaceCompleteMarkdown(
  api: CrepeEditorApi,
  markdown: string,
  expectedMarkdown: string,
  baseline = api.getFullDocument?.(),
): Promise<void> {
  if (readCompleteMarkdown(api) !== expectedMarkdown) {
    throw new Error(tNote('contentChanged', '内容已在其他窗口更新，请刷新后重试'));
  }

  const canonical = api.normalizeMarkdown?.(markdown) ?? markdown;

  if (api.replaceFullDocument && baseline) {
    const applied = await api.replaceFullDocument(markdown, baseline);
    if (applied.markdown !== canonical) throw new Error(tNote('replaceVerifyFailed', '全文替换后的内容验证失败'));
  } else if (api.replaceFullMarkdown) {
    const changed = await api.replaceFullMarkdown(canonical, { expectedMarkdown });
    if (!changed) throw new Error(tNote('replaceRejected', '全文替换被编辑器拒绝'));
  } else {
    if (api.isDocumentWindowed?.()) {
      throw new Error(tNote('fullWriteUnsupported', '长笔记编辑器暂不支持一次性写入全文'));
    }
    if (!api.setMarkdown(canonical)) {
      throw new Error(tNote('setMarkdownRejected', '编辑器未能应用更新后的笔记内容'));
    }
    if (api.getMarkdown() !== canonical) {
      throw new Error(tNote('setMarkdownVerifyFailed', '更新笔记内容后的校验未通过'));
    }
    await flushRequired(api);
  }

  if (readCompleteMarkdown(api) !== canonical) {
    throw new Error(tNote('replaceVerifyFailed', '全文替换后的内容验证失败'));
  }
}

function recordMarkdownInverse(
  run: AcrRunContext,
  api: CrepeEditorApi,
  before: string,
  after: string,
  label: string,
): void {
  run.ledger.record(
    run.runId,
    async () => {
      const current = readCompleteMarkdown(api);
      if (current === before) {
        // A previous attempt changed the editor but failed while saving. Retrying must
        // persist the already-restored content instead of applying the inverse twice.
        await flushRequired(api);
        return;
      }
      if (current !== after) {
        throw new Error('撤销冲突：笔记在 Agent 操作后又被用户或其他窗口修改');
      }
      await replaceCompleteMarkdown(api, before, after);
    },
    `撤销：${label}`,
  );
}

/** 结构化块的停留/显现时长：≈ 半个打字间隔每字，夹在 [5, 40] 个打字间隔 */
export function structuredDwellMs(profile: PacingProfile, length: number): number {
  if (profile.instant || profile.typeIntervalMs <= 0 || profile.opIntervalMs <= 0) return 0;
  const raw = (length * profile.typeIntervalMs) / 2;
  return Math.round(Math.min(40 * profile.typeIntervalMs, Math.max(5 * profile.typeIntervalMs, raw)));
}

/** 用户正在 IME 组合时不插入（会打断候选）：等组合结束，最多 COMPOSITION_WAIT_MAX_MS 兜底 */
const COMPOSITION_WAIT_MAX_MS = 10000;
async function waitForCompositionEnd(run: AcrRunContext, api: CrepeEditorApi): Promise<void> {
  const startedAt = Date.now();
  while (api.getUserActivity?.().composing && !abortFlags.get(run.runId)
    && Date.now() - startedAt < COMPOSITION_WAIT_MAX_MS) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export interface AtomicMarkdownStep {
  before: string;
  after: string;
}

function findClosestOccurrence(haystack: string, needle: string, targetIdx: number): number {
  if (!needle) return -1;
  let bestIdx = -1;
  let bestDist = Infinity;
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
    from = idx + 1;
  }
  return bestIdx;
}

/**
 * 反转原子写入步骤：从 `afterFinal` 逆向剥离每次 Agent 写入的纯净变更，
 * 保留 `beforeFallback → afterFinal` 期间用户在热暂停或批次停顿间隙手动输入的内容；
 * 若无步骤或无法唯一定位，则安全退回 `beforeFallback`。
 */
export function computeCleanUndoTarget(
  beforeFallback: string,
  afterFinal: string,
  steps: readonly AtomicMarkdownStep[],
): string {
  if (steps.length === 0) return beforeFallback;

  const coalesced: AtomicMarkdownStep[] = [];
  for (const step of steps) {
    if (step.before === step.after) continue;
    const prev = coalesced[coalesced.length - 1];
    if (prev && prev.after === step.before) {
      prev.after = step.after;
    } else {
      coalesced.push({ before: step.before, after: step.after });
    }
  }
  if (coalesced.length === 0) return beforeFallback;

  let doc = afterFinal;
  for (let i = coalesced.length - 1; i >= 0; i -= 1) {
    const { before, after } = coalesced[i]!;
    if (doc === after) {
      doc = before;
      continue;
    }
    let prefix = 0;
    const minLen = Math.min(before.length, after.length);
    while (prefix < minLen && before[prefix] === after[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < minLen - prefix &&
      before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const removed = before.slice(prefix, before.length - suffix);
    const added = after.slice(prefix, after.length - suffix);
    if (added === removed) continue;
    if (!added) return beforeFallback;

    if (doc.slice(prefix, prefix + added.length) === added) {
      doc = doc.slice(0, prefix) + removed + doc.slice(prefix + added.length);
      continue;
    }

    const exactIdx = findClosestOccurrence(doc, added, prefix);
    if (exactIdx >= 0) {
      doc = doc.slice(0, exactIdx) + removed + doc.slice(exactIdx + added.length);
      continue;
    }

    // 边界容错：用户在热暂停期间常把光标放在文末（AI 刚插入块的末尾、尾部换行之前）打字，
    // 导致 `## 标题\n` 变成 `## 标题<用户手打>\n`，或 Markdown 规范化增减了首尾换行。
    const addedNoTrail = added.replace(/[\r\n]+$/, '');
    const addedCore = addedNoTrail.replace(/^[\r\n]+/, '');
    const leadingNewlines = addedNoTrail.slice(0, addedNoTrail.length - addedCore.length);
    let stripped = false;

    if (addedNoTrail && addedNoTrail !== added) {
      const idx = findClosestOccurrence(doc, addedNoTrail, prefix);
      if (idx >= 0) {
        const afterEnd = doc[idx + addedNoTrail.length] ?? '';
        const keepSep = !removed && leadingNewlines && afterEnd && afterEnd !== '\n' && afterEnd !== '\r'
          ? leadingNewlines
          : '';
        doc = doc.slice(0, idx) + removed + keepSep + doc.slice(idx + addedNoTrail.length);
        stripped = true;
      }
    }

    if (!stripped && addedCore && addedCore !== added && addedCore !== addedNoTrail) {
      const idx = findClosestOccurrence(doc, addedCore, prefix);
      if (idx >= 0) {
        doc = doc.slice(0, idx) + removed + doc.slice(idx + addedCore.length);
        doc = doc.replace(/\n{3,}/g, '\n\n');
        stripped = true;
      }
    }

    if (!stripped && !removed) {
      const nonEmptyLines = addedCore.split(/\r?\n/).filter((line) => line.trim().length > 0);
      if (nonEmptyLines.length > 1) {
        let candidate = doc;
        let allMatched = true;
        for (let li = nonEmptyLines.length - 1; li >= 0; li -= 1) {
          const line = nonEmptyLines[li]!;
          const idx = findClosestOccurrence(candidate, line, prefix);
          if (idx < 0) {
            allMatched = false;
            break;
          }
          candidate = candidate.slice(0, idx) + candidate.slice(idx + line.length);
        }
        if (allMatched) {
          doc = candidate.replace(/\n{3,}/g, '\n\n');
          stripped = true;
        }
      }
    }

    if (!stripped) return beforeFallback;
  }
  return doc;
}

function normalizeInsertAnchor(op: AgentOp): NoteAnchor | undefined {
  const anchor = parseAnchor(op.anchor);
  if (!anchor) return undefined;
  const payloadPos = (op.payload as { position?: unknown } | null | undefined)?.position;
  const heading = (anchor.heading ?? anchor.section ?? '').trim();
  if (anchor.position === 'afterHeading' && heading && payloadPos !== 'after_heading') {
    return { ...anchor, position: 'sectionEnd' };
  }
  return anchor;
}

async function applyNoteInsert(
  run: AcrRunContext,
  op: AgentOp,
  api: CrepeEditorApi,
  stepIndex: number,
  totalOps: number,
): Promise<{
  ok: boolean;
  reason?: string;
  startPos?: number;
  endPos?: number;
  atomicSteps: AtomicMarkdownStep[];
}> {
  const atomicSteps: AtomicMarkdownStep[] = [];
  const text = extractInsertText(op.payload);
  if (!text) {
    return { ok: false, reason: tNote('emptyInsert', '插入内容为空'), atomicSteps };
  }

  const anchor = normalizeInsertAnchor(op);
  let startPos = resolveNoteAnchorPos(api, anchor);
  if (startPos == null && anchor?.position === 'sectionEnd') {
    const fallbackHeading = (anchor.heading ?? anchor.section ?? '').trim();
    if (fallbackHeading) startPos = api.resolveHeadingPos(fallbackHeading);
  }
  if (startPos == null) {
    return {
      ok: false,
      reason: anchor?.heading || anchor?.section
        ? tNote('anchorUnresolvedNamed', '无法解析锚点「{{anchor}}」', {
          anchor: (anchor.heading ?? anchor.section)!,
        })
        : tNote('anchorUnresolved', '无法解析锚点'),
      atomicSteps,
    };
  }

  const profile: PacingProfile = run.pacing.profile;
  const batches = splitTextIntoBatches(text, profile.typeBatchMin, profile.typeBatchMax);

  api.agentSignal({ type: 'caret', pos: startPos } satisfies AgentHighlightMeta);

  let pos = startPos;
  /** 账本用：首批实际插入起点（可能因用户编辑被 remap） */
  let ledgerFrom: number | null = null;
  let inserted = 0;

  if (requiresStructuredMarkdownInsertion(text) && api.agentInsertMarkdown) {
    // 块级流式：按顶层 Markdown 块逐段解析插入，保留结构的同时呈现
    // 渐进演出（AI 光标、滚动跟随、节奏与逐块进度），替代一次性整段落地。
    const segments = splitMarkdownIntoSegments(text);
    let structuredChars = 0;
    let structuredFrom: number | null = null;
    let structuredFailed: string | null = null;

    for (let si = 0; si < segments.length; si++) {
      if (abortFlags.get(run.runId)) {
        return {
          ok: false,
          reason: 'aborted',
          startPos: structuredFrom ?? startPos,
          endPos: pos,
          atomicSteps,
        };
      }
      const pause = await run.checkPaused();
      if (pause === 'abort') {
        abortFlags.set(run.runId, true);
        return {
          ok: false,
          reason: 'aborted',
          startPos: structuredFrom ?? startPos,
          endPos: pos,
          atomicSteps,
        };
      }

      await waitForCompositionEnd(run, api);
      const mappedPos = remapInsertPos(api, pos);
      // 每块先落地、再按字数停留：停留时长同时作为该块逐行显现的动画时长，
      // 上一块显现完下一块才出现（normal ≈ 12ms/字，夹在 5–40 个打字间隔之间）
      const dwellMs = structuredDwellMs(profile, segments[si]!.length);
      const stepBefore = readCompleteMarkdown(api);
      const insertedRange = api.agentInsertMarkdown(segments[si]!, mappedPos, dwellMs || undefined);
      if (!insertedRange || insertedRange.to <= insertedRange.from) {
        structuredFailed = tNote(
          'structuredSegmentUnconfirmed',
          '编辑器未确认第 {{index}}/{{total}} 段结构化插入',
          { index: si + 1, total: segments.length },
        );
        break;
      }
      const stepAfter = readCompleteMarkdown(api);
      if (stepAfter !== stepBefore) {
        atomicSteps.push({ before: stepBefore, after: stepAfter });
      }
      if (structuredFrom == null) structuredFrom = insertedRange.from;
      pos = insertedRange.to;
      structuredChars += segments[si]!.length;
      run.reportProgress(
        stepIndex,
        totalOps,
        tNote('progressChars', '{{label}}（{{done}}/{{total}}）', {
          label: op.label,
          done: Math.min(structuredChars, text.length),
          total: text.length,
        }),
        run.target.resourceId,
      );
      if (dwellMs > 0) await run.pacing.tick(dwellMs / profile.opIntervalMs);
    }

    if (structuredFailed == null && structuredFrom != null) {
      return { ok: true, startPos: structuredFrom, endPos: pos, atomicSteps };
    }
    if (structuredFrom != null) {
      // 中途失败：已插入的前缀如实返回区间，交由调用方记账/报告
      return {
        ok: false,
        reason: structuredFailed ?? tNote('structuredInsertFailed', '结构化插入失败'),
        startPos: structuredFrom,
        endPos: pos,
        atomicSteps,
      };
    }
    // 首段即失败：回落到纯文本打字机路径（与旧行为一致）
    pos = startPos;
  }

  for (let bi = 0; bi < batches.length; bi++) {
    if (abortFlags.get(run.runId)) {
      return {
        ok: false,
        reason: 'aborted',
        startPos: ledgerFrom ?? startPos,
        endPos: pos,
        atomicSteps,
      };
    }

    const pause = await run.checkPaused();
    if (pause === 'abort') {
      abortFlags.set(run.runId, true);
      return {
        ok: false,
        reason: 'aborted',
        startPos: ledgerFrom ?? startPos,
        endPos: pos,
        atomicSteps,
      };
    }

    // 打字机节拍：用 typeIntervalMs 相对 opIntervalMs 的权重
    const cost =
      profile.opIntervalMs > 0
        ? profile.typeIntervalMs / profile.opIntervalMs
        : 1;
    await run.pacing.tick(profile.instant ? 0 : Math.max(0.05, cost));

    if (abortFlags.get(run.runId)) {
      return {
        ok: false,
        reason: 'aborted',
        startPos: ledgerFrom ?? startPos,
        endPos: pos,
        atomicSteps,
      };
    }

    await waitForCompositionEnd(run, api);
    // R2-03：用户他处打字后，经 decoration mapping 重取插入点
    pos = remapInsertPos(api, pos);

    const chunk = batches[bi]!;
    const stepBefore = readCompleteMarkdown(api);
    const insertedRange = api.agentInsert(chunk, pos);
    if (!insertedRange || insertedRange.to <= insertedRange.from) {
      return {
        ok: false,
        reason: tNote('textInsertUnconfirmed', '编辑器未确认文本插入'),
        startPos: ledgerFrom ?? startPos,
        endPos: pos,
        atomicSteps,
      };
    }
    const stepAfter = readCompleteMarkdown(api);
    if (stepAfter !== stepBefore) {
      atomicSteps.push({ before: stepBefore, after: stepAfter });
    }
    pos = insertedRange.cursor;
    if (ledgerFrom == null) ledgerFrom = insertedRange.from;
    inserted += chunk.length;

    run.reportProgress(
      stepIndex,
      totalOps,
      `${op.label}（${inserted}/${text.length}）`,
      run.target.resourceId,
    );
  }

  // 结束时再读一次高亮区间，保证账本覆盖整段 agent 插入（含用户交错后的 map）
  const hl = readAgentHighlightState(api);
  let endPos = pos;
  let fromPos = ledgerFrom ?? startPos;
  if (hl && hl.ranges.length > 0) {
    const nonFading = hl.ranges.filter((r) => !r.fading);
    const useRanges = nonFading.length > 0 ? nonFading : hl.ranges;
    fromPos = Math.min(...useRanges.map((r) => r.from));
    endPos = Math.max(...useRanges.map((r) => r.to));
  }

  return { ok: true, startPos: fromPos, endPos, atomicSteps };
}

function handleDestructiveSuggestion(
  run: AcrRunContext,
  op: AgentOp,
): AcrReceipt {
  const noteId = run.target.resourceId ?? '';
  const requestId = `${run.runId}:${op.kind}:${Date.now()}`;
  const anchor = parseAnchor(op.anchor);
  const section = anchor?.heading ?? anchor?.section;

  // ACR 4.0：建议被认领后把 presence 置为 reviewing；Accept/Reject/卸载时清除
  let clearReviewing: (() => void) | null = null;
  const onSettled = () => {
    const clear = clearReviewing;
    clearReviewing = null;
    try {
      clear?.();
    } catch {
      /* presence 已被清理 */
    }
  };

  let disposition: SuggestionDisposition;
  if (op.kind === 'note_replace') {
    const payload = (op.payload ?? {}) as {
      search?: string;
      replace?: string;
      isRegex?: boolean;
      section?: string;
      replaceAll?: boolean;
    };
    const effectiveSection = typeof payload.section === 'string' && payload.section.trim()
      ? payload.section
      : section;
    disposition = dispatchSuggestionEvent({
      requestId,
      noteId,
      targetWindowId: run.windowId ?? undefined,
      operation: 'replace',
      search: payload.search,
      replace: payload.replace,
      isRegex: payload.isRegex,
      ...(effectiveSection !== undefined ? { section: effectiveSection } : {}),
      ...(typeof payload.replaceAll === 'boolean' ? { replaceAll: payload.replaceAll } : {}),
      onSettled,
    });
  } else {
    // note_set
    const payload = (op.payload ?? {}) as { content?: string };
    disposition = dispatchSuggestionEvent({
      requestId,
      noteId,
      targetWindowId: run.windowId ?? undefined,
      operation: 'set',
      content: payload.content,
      section,
      onSettled,
    });
  }

  if (disposition.accepted) {
    clearReviewing = markSuggestionReviewingGuarded(
      run.windowId,
      run.runId,
      tNote('reviewingLabel', '等待确认：{{label}}', { label: op.label }),
    );
  }

  if (!disposition.accepted) {
    return emptyReceipt({
      status: 'failed',
      mode: 'suggestion',
      totalOps: 1,
      entityIds: noteId ? [noteId] : [],
      undone: [op.label],
      message: tNote('suggestionNotCreatedReason', '编辑建议未建立：{{reason}}', {
        reason: 'reason' in disposition
          ? disposition.reason
          : tNote('unknownReason', '未知原因'),
      }),
    });
  }

  return emptyReceipt({
    status: 'completed',
    mode: 'suggestion',
    applied: 0,
    totalOps: 1,
    entityIds: noteId ? [noteId] : [],
    done: [tNote('suggestionSubmittedItem', '已提交建议：{{label}}', { label: op.label })],
    undone: [],
    suggestionPending: true,
    message: tNote(
      'suggestionSubmitted',
      '已提交编辑建议，请在对比面板确认或放弃',
    ),
  });
}

function computeWindowedInsertion(
  original: string,
  text: string,
  anchor: NoteAnchor | undefined,
): { content: string; error?: string } {
  const position = anchor?.position ?? 'end';
  if (position === 'end') return { content: original + text };
  if (position === 'offset') {
    return {
      content: original,
      error: i18n.t('forms:note_driver.windowed_offset_unsupported'),
    };
  }

  const heading = (anchor?.heading ?? anchor?.section ?? '').trim();
  if (!heading) {
    return { content: original, error: i18n.t('forms:note_driver.after_heading_missing_title') };
  }

  if (position === 'sectionEnd') {
    const slice = resolveMarkdownSectionSlice(original, heading);
    if (!slice) {
      return { content: original, error: i18n.t('forms:note_driver.heading_not_found', { heading }) };
    }
    const prefix = original.slice(0, slice.end).replace(/[\r\n]+$/, '');
    const suffix = original.slice(slice.end);
    const sep = suffix.length > 0
      ? (text.endsWith('\n') ? '' : '\n')
      : (original.endsWith('\n') && !text.endsWith('\n') ? '\n' : '');
    return {
      content: `${prefix}\n\n${text}${sep}${suffix}`,
    };
  }

  let offset = 0;
  for (const line of original.split('\n')) {
    const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (match?.[1]?.trim() === heading) {
      const lineEnd = offset + line.length;
      const insertAt = lineEnd < original.length ? lineEnd + 1 : lineEnd;
      const suffix = original.slice(insertAt);
      const separator = suffix.length > 0 && !text.endsWith('\n') ? '\n' : '';
      return {
        content: original.slice(0, insertAt) + text + separator + suffix,
      };
    }
    offset += line.length + 1;
  }
  return { content: original, error: i18n.t('forms:note_driver.heading_not_found', { heading }) };
}

async function applyWindowedNoteInsert(
  run: AcrRunContext,
  op: AgentOp,
  api: CrepeEditorApi,
): Promise<{ ok: boolean; reason?: string; before?: string; after?: string }> {
  const text = extractInsertText(op.payload);
  if (!text) return { ok: false, reason: tNote('emptyInsert', '插入内容为空') };

  const baseline = api.getFullDocument?.();
  const before = baseline?.markdown ?? readCompleteMarkdown(api);
  const computed = computeWindowedInsertion(before, text, normalizeInsertAnchor(op));
  if (computed.error) return { ok: false, reason: computed.error };
  if (!api.replaceFullDocument && !api.replaceFullMarkdown) {
    return { ok: false, reason: tNote('fullWriteUnsupported', '长笔记编辑器暂不支持一次性写入全文') };
  }

  try {
    computed.content = api.normalizeMarkdown?.(computed.content) ?? computed.content;
    await run.pacing.tick(run.pacing.profile.instant ? 0 : 1);
    await replaceCompleteMarkdown(api, computed.content, before, baseline);
    // 长笔记走全文写入，没有逐批演出：至少把落地的段落闪一下并滚入视口
    try { api.agentFlashChange?.(before, computed.content); } catch { /* 演出失败不影响写入 */ }
    return { ok: true, before, after: computed.content };
  } catch (error) {
    const current = readCompleteMarkdown(api);
    if (current === computed.content) {
      return {
        ok: true,
        before,
        after: computed.content,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * clean 窗破坏类：直接 setMarkdown（触发 onChange→autosave），记账本为整篇还原。
 */
async function applyDestructiveDirect(
  run: AcrRunContext,
  op: AgentOp,
  api: CrepeEditorApi,
): Promise<{
  ok: boolean;
  reason?: string;
  previousMarkdown?: string;
  nextMarkdown?: string;
  persistenceError?: string;
}> {
  let previous = '';
  let baseline: FullDocumentSnapshot | undefined;
  try {
    baseline = api.getFullDocument?.();
    previous = baseline?.markdown ?? readCompleteMarkdown(api);
  } catch {
    return { ok: false, reason: tNote('readFailed', '无法读取当前笔记正文') };
  }
  const computed = computeDestructiveMarkdown(previous, op);
  if (computed.error) {
    return { ok: false, reason: computed.error };
  }
  try {
    computed.content = api.normalizeMarkdown?.(computed.content) ?? computed.content;
    await replaceCompleteMarkdown(api, computed.content, previous, baseline);
  } catch (err) {
    const reason = err instanceof Error ? err.message : tNote('setMarkdownFailed', '更新笔记内容失败');
    if (readCompleteMarkdown(api) !== computed.content) {
      return { ok: false, reason };
    }
    recordMarkdownInverse(run, api, previous, computed.content, op.label);
    return {
      ok: true,
      previousMarkdown: previous,
      nextMarkdown: computed.content,
      persistenceError: reason,
    };
  }
  recordMarkdownInverse(run, api, previous, computed.content, op.label);
  return {
    ok: true,
    previousMarkdown: previous,
    nextMarkdown: computed.content,
  };
}

export const noteDriver: CollabDriver = {
  typeId: 'note',

  probe(target: AcrTarget): AcrProbeState {
    const id = target.resourceId;
    if (!id) return 'closed';
    // ACR 4.0：target 带 windowId 时严格按 windowId 取编辑器，
    // 消除 probe 命中「最近注册实例」而 apply 命中另一实例的探测漂移；
    // 仅在真无 windowId 时才回落最近注册。
    const api = getNoteEditor(id, target.windowId);
    if (!api) {
      // 无注册 editor（或指定窗口未挂载该资源）→ closed，让 Rust 回落后端
      return 'closed';
    }
    // S-SUG-04 / DESIGN §1.1：编辑器真实持焦 → hot（dirty 仍由 probe.ts 优先）
    if (isNoteEditorHot(api)) {
      return 'hot';
    }
    return 'clean';
  },

  async apply(run: AcrRunContext, ops: AgentOp[]): Promise<AcrReceipt> {
    abortFlags.set(run.runId, false);
    clearFadeTimer(run.runId);

    const resourceId = run.target.resourceId;
    if (!resourceId) {
      return emptyReceipt({
        status: 'failed',
        mode: 'frontend',
        totalOps: ops.length,
        undone: ops.map((o) => o.label),
        message: tNote('missingResourceId', '缺少笔记标识，无法定位笔记窗口'),
      });
    }

    const api = getNoteEditor(resourceId, run.windowId ?? undefined);
    if (!api) {
      return emptyReceipt({
        status: 'failed',
        mode: 'frontend',
        totalOps: ops.length,
        undone: ops.map((o) => o.label),
        message: tNote(
          'editorNotMounted',
          '笔记窗口尚未打开或未就绪，请先打开对应笔记后重试',
        ),
      });
    }

    // 本次运行的起点正文：结束时交给笔记宿主，提供「撤销本次修改」入口
    let runBaseline: string | null = null;
    try { runBaseline = readCompleteMarkdown(api); } catch { runBaseline = null; }

    const done: string[] = [];
    const undone: string[] = [];
    const entityIds: string[] = [resourceId];
    const allAtomicSteps: AtomicMarkdownStep[] = [];
    let applied = 0;
    let aborted = false;
    let lastInsertEnd: number | null = null;
    let persistenceError: string | null = null;
    let pendingSuggestion: AcrReceipt | null = null;
    let suggestionError: string | null = null;

    for (let i = 0; i < ops.length; i++) {
      if (abortFlags.get(run.runId)) {
        aborted = true;
        for (let j = i; j < ops.length; j++) {
          undone.push(ops[j]!.label);
        }
        break;
      }

      const op = ops[i]!;
      const pause = await run.checkPaused();
      if (pause === 'abort') {
        abortFlags.set(run.runId, true);
        aborted = true;
        for (let j = i; j < ops.length; j++) {
          undone.push(ops[j]!.label);
        }
        break;
      }

      run.reportProgress(i + 1, ops.length, op.label, resourceId);

      if (op.kind === 'note_replace' || op.kind === 'note_set') {
        let previous = '';
        try {
          previous = api.getFullDocument?.()?.markdown ?? readCompleteMarkdown(api);
        } catch {
          undone.push(op.label);
          run.reportProgress(
            i + 1,
            ops.length,
            tNote('readFailed', '无法读取当前笔记正文'),
            resourceId,
          );
          continue;
        }

        const precheck = computeDestructiveMarkdown(previous, op);
        if (precheck.error) {
          undone.push(op.label);
          run.reportProgress(i + 1, ops.length, precheck.error, resourceId);
          continue;
        }

        // C4 §3.2.1：非空笔记（无论 clean / dirty / hot）一律进入视觉审阅建议流；仅空白笔记首次填充允许直写
        if (shouldUseSuggestionMode(resourceId, api, previous)) {
          const suggestion = handleDestructiveSuggestion(run, op);
          if (suggestion.suggestionPending) {
            pendingSuggestion = suggestion;
            done.push(...suggestion.done);
          } else {
            suggestionError = suggestion.message ?? tNote('suggestionNotCreated', '编辑建议未建立');
            undone.push(op.label);
          }
          // suggestion 未改文档：applied 保持 0（与 mindmapDriver 一致）
          // 建议需要用户作出决定，后续 op 不能越过这个决策点继续执行。
          for (let j = i + 1; j < ops.length; j++) {
            undone.push(ops[j]!.label);
          }
          break;
        }

        const direct = await applyDestructiveDirect(run, op, api);
        if (direct.ok) {
          applied += 1;
          done.push(op.label);
          if (
            direct.previousMarkdown !== undefined
            && direct.nextMarkdown !== undefined
            && direct.previousMarkdown !== direct.nextMarkdown
          ) {
            allAtomicSteps.push({
              before: direct.previousMarkdown,
              after: direct.nextMarkdown,
            });
          }
          // ACR 4.0：直改瞬变后对变更区域做一次滚动定位 + 渐隐 flash 演出
          if (
            direct.previousMarkdown !== undefined
            && direct.nextMarkdown !== undefined
          ) {
            try {
              api.agentFlashChange?.(direct.previousMarkdown, direct.nextMarkdown);
            } catch {
              /* 演出失败不影响回执 */
            }
          }
          if (direct.persistenceError) {
            persistenceError = direct.persistenceError;
            for (let j = i + 1; j < ops.length; j++) undone.push(ops[j]!.label);
            break;
          }
        } else {
          undone.push(op.label);
          run.reportProgress(
            i + 1,
            ops.length,
            direct.reason ?? tNote('destructiveWriteFailed', '破坏类写入失败'),
            resourceId,
          );
        }
        continue;
      }

      if (op.kind !== 'note_insert' && op.kind !== 'note_append') {
        undone.push(op.label);
        run.reportProgress(
          i + 1,
          ops.length,
          tNote('unsupportedOp', '不支持的操作类型：{{kind}}', { kind: op.kind }),
          resourceId,
        );
        continue;
      }

      // S-SUG-04：hot 追加先暂停等待光标离开（非 suggestion）
      const hotWait = await waitWhileNoteHot(run, api, resourceId, i + 1, ops.length);
      if (hotWait === 'abort') {
        aborted = true;
        undone.push(op.label);
        for (let j = i + 1; j < ops.length; j++) {
          undone.push(ops[j]!.label);
        }
        break;
      }

      if (api.isDocumentWindowed?.()) {
        const result = await applyWindowedNoteInsert(run, op, api);
        if (result.ok && result.before !== undefined && result.after !== undefined) {
          applied += 1;
          done.push(op.label);
          if (result.before !== result.after) {
            allAtomicSteps.push({ before: result.before, after: result.after });
          }
          recordMarkdownInverse(run, api, result.before, result.after, op.label);
          if (result.reason) {
            persistenceError = result.reason;
            for (let j = i + 1; j < ops.length; j++) undone.push(ops[j]!.label);
            break;
          }
        } else {
          undone.push(op.label);
          run.reportProgress(
            i + 1,
            ops.length,
            result.reason ?? tNote('windowedWriteFailed', '长笔记全文写入失败'),
            resourceId,
          );
        }
        continue;
      }

      const beforeInsert = readCompleteMarkdown(api);
      const result = await applyNoteInsert(run, op, api, i + 1, ops.length);
      if (applied === 0 && result.atomicSteps.length > 0) {
        // 首次实际写入前可能经历了热暂停/组合态等待，用首步写入前快照刷新基线以保留用户并发输入
        runBaseline = result.atomicSteps[0]!.before;
      }
      allAtomicSteps.push(...result.atomicSteps);
      if (result.ok && result.startPos != null && result.endPos != null) {
        const afterInsert = readCompleteMarkdown(api);
        if (afterInsert === beforeInsert) {
          undone.push(op.label);
          run.reportProgress(
            i + 1,
            ops.length,
            tNote('contentUnchanged', '编辑器未确认正文发生变化'),
            resourceId,
          );
          continue;
        }
        lastInsertEnd = result.endPos;
        applied += 1;
        done.push(op.label);
        const undoBefore = computeCleanUndoTarget(beforeInsert, afterInsert, result.atomicSteps);
        recordMarkdownInverse(run, api, undoBefore, afterInsert, op.label);
        try {
          await flushRequired(api);
        } catch (error) {
          persistenceError = error instanceof Error ? error.message : String(error);
          for (let j = i + 1; j < ops.length; j++) undone.push(ops[j]!.label);
          break;
        }
      } else if (result.reason === 'aborted') {
        aborted = true;
        if (result.startPos != null && result.endPos != null && result.endPos > result.startPos) {
          const afterInsert = readCompleteMarkdown(api);
          if (afterInsert !== beforeInsert) {
            applied += 1;
            const partialLabel = tNote('partialItem', '{{label}}（部分）', { label: op.label });
            done.push(partialLabel);
            const undoBefore = computeCleanUndoTarget(beforeInsert, afterInsert, result.atomicSteps);
            recordMarkdownInverse(run, api, undoBefore, afterInsert, partialLabel);
            try {
              await flushRequired(api);
            } catch (error) {
              persistenceError = error instanceof Error ? error.message : String(error);
            }
          }
        }
        undone.push(op.label);
        for (let j = i + 1; j < ops.length; j++) {
          undone.push(ops[j]!.label);
        }
        break;
      } else {
        // 非中止失败也可能已经插入了前缀（块级流式中途失败）：如实记账并持久化，
        // 避免编辑器里出现无账本、未保存确认的“幽灵内容”。
        const afterInsert = readCompleteMarkdown(api);
        if (afterInsert !== beforeInsert) {
          applied += 1;
          const partialLabel = tNote('partialItem', '{{label}}（部分）', { label: op.label });
          done.push(partialLabel);
          const undoBefore = computeCleanUndoTarget(beforeInsert, afterInsert, result.atomicSteps);
          recordMarkdownInverse(run, api, undoBefore, afterInsert, partialLabel);
          try {
            await flushRequired(api);
          } catch (error) {
            persistenceError = error instanceof Error ? error.message : String(error);
          }
        }
        undone.push(op.label);
        run.reportProgress(
          i + 1,
          ops.length,
          result.reason ?? tNote('insertFailed', '插入失败'),
          resourceId,
        );
        if (persistenceError) {
          for (let j = i + 1; j < ops.length; j++) undone.push(ops[j]!.label);
          break;
        }
      }
    }

    if (persistenceError) {
      run.reportProgress(
        Math.max(1, done.length),
        ops.length,
        tNote('appliedSaveFailed', '内容已应用，但自动保存失败：{{error}}', {
          error: persistenceError,
        }),
        resourceId,
      );
    }

    if (applied > 0 && runBaseline != null && typeof window !== 'undefined') {
      try {
        const after = readCompleteMarkdown(api);
        if (after !== runBaseline) {
          const undoBefore = computeCleanUndoTarget(runBaseline, after, allAtomicSteps);
          if (after !== undoBefore) {
            dispatchTypedEvent('notes:agent-applied', {
              noteId: resourceId,
              windowId: run.windowId ?? undefined,
              before: undoBefore,
              after,
            });
          }
        }
      } catch { /* 读取失败时不提供撤销入口 */ }
    }

    // 结束演出：fadeRun → 3s 后 clearAll
    try {
      if (lastInsertEnd != null || applied > 0) {
        api.agentSignal({ type: 'fadeRun' });
        scheduleFadeClear(run.runId, api);
      } else {
        api.agentSignal({ type: 'clearAll' });
      }
    } catch {
      /* ignore */
    }

    abortFlags.delete(run.runId);

    const status = aborted
      ? 'partial'
      : persistenceError
        ? 'partial'
        : pendingSuggestion && undone.length > 0
          ? 'partial'
        : undone.length > 0 && applied === 0
          ? 'failed'
          : undone.length > 0
            ? 'partial'
            : 'completed';

    const receipt = emptyReceipt({
      status,
      mode: pendingSuggestion || suggestionError ? 'suggestion' : 'frontend',
      applied,
      totalOps: ops.length,
      entityIds,
      done,
      undone,
      suggestionPending: pendingSuggestion ? true : undefined,
      message: aborted
        ? tNote('abortedPartial', '操作已中断，已返回部分结果')
        : persistenceError
          ? tNote('appliedInWindowSaveFailed', '内容已在窗口中应用，但自动保存失败：{{error}}', {
            error: persistenceError,
          })
          : suggestionError
            ? suggestionError
          : pendingSuggestion
            ? undone.length > 0
              ? tNote('suggestionStepsPending', '已提交编辑建议；建议后的步骤尚未执行：{{steps}}', {
                steps: joinSteps(undone),
              })
              : applied > 0
                ? tNote(
                  'savedSuggestionPending',
                  '前序内容已保存，编辑建议请在对比面板确认或放弃',
                )
                : pendingSuggestion.message
          : status === 'completed'
            ? tNote('appliedAndSaved', '已在前端实时应用并保存')
            : undone.length > 0
              ? tNote('stepsIncomplete', '部分步骤未完成：{{steps}}', { steps: joinSteps(undone) })
              : undefined,
    });
    return aborted ? withUserPatch(receipt, 'note') : receipt;
  },

  abort(runId: string): AcrReceipt {
    abortFlags.set(runId, true);
    clearFadeTimer(runId);
    return withUserPatch(
      emptyReceipt({
        status: 'partial',
        mode: 'frontend',
        done: [],
        undone: [tNote('remainingAborted', '已中止剩余步骤')],
        message: tNote('aborted', '笔记编辑已中止'),
      }),
      'note',
    );
  },
};

export function registerNoteDriver(stage: StageManagerApi): void {
  stage.registerDriver(noteDriver);
  const sm = stage as StageManagerApi & { resumeRun?: (runId: string) => void };
  bindNoteHotPauseHooks({
    pauseRun: (id) => sm.pauseRun(id),
    resumeRun: (id) => {
      sm.resumeRun?.(id);
    },
  });
}

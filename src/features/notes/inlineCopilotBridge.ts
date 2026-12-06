/**
 * 笔记编辑器原位 AI 微指令（Inline Copilot）、课堂录音双流融合与冲突副本桥接层
 *
 * 设计目标：
 * - 将伴随 Agent 提示词编排、选区引用挂载、音频资产归档与冲突另存逻辑从 NotesCrepeEditor 抽离
 * - 引导伴随 Agent 优先调用本地笔记工具（note_replace / note_append）走 AIDiffPanel OCC 审阅闭环
 * - 对苏格拉底启发模式严格限制直接改写，改为对话式循序追问
 */

import { editorViewCtx, parserCtx } from '@milkdown/kit/core';
import { Fragment, Slice } from '@milkdown/prose/model';
import type { CrepeEditorApi } from '@/components/crepe';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { dispatchTypedEvent } from '@/events/registry';
import { workbenchBus } from '@/features/workbench';
import { openQuickAssistantWindow } from '@/quick-assistant/window';
import { getErrorMessage } from '@/utils/errorUtils';
import { NotesAPI } from '@/utils/notesApi';
import { isMobilePlatform } from '@/utils/platform';
import type { NoteInlineCopilotIntentPayload } from './components/NoteInlineCopilotBar';
import type { NoteConflictAction } from './hooks/useNoteConflict';
import {
  bindPendingLectureMediaRefs,
  buildLectureSynthesisPrompt,
  type LectureRecordingResult,
} from './lectureAudioSync';
import { refreshWikilinkNotesCache } from './wikilinkNotesCache';

export const OPEN_INLINE_COPILOT_EVENT = 'notes:open-inline-copilot';
export const LEGACY_OPEN_INLINE_COPILOT_EVENT = 'NOTES_OPEN_INLINE_COPILOT';
export const TOGGLE_ACTIVE_RECALL_EVENT = 'notes:toggle-active-recall';
export const LEGACY_TOGGLE_ACTIVE_RECALL_EVENT = 'NOTES_TOGGLE_ACTIVE_RECALL';
export const TOGGLE_LECTURE_RECORDER_EVENT = 'notes:toggle-lecture-recorder';
export const INSERT_WIKILINK_EVENT = 'notes:insert-wikilink';
export const INLINE_COPILOT_SUBMITTED_EVENT = 'notes:inline-copilot-submitted';
export const LECTURE_SYNTHESIS_DISPATCHED_EVENT = 'notes:lecture-synthesis-dispatched';

export interface OpenInlineCopilotEventDetail {
  noteId?: string;
  paneId?: 'main' | 'right';
  selectedText?: string;
  activeHeading?: string;
  surroundingExcerpt?: string;
}

export interface ToggleActiveRecallEventDetail {
  noteId?: string;
  paneId?: 'main' | 'right';
  active?: boolean;
}

export interface ToggleLectureRecorderEventDetail {
  noteId?: string;
  paneId?: 'main' | 'right';
  open?: boolean;
}

export interface InsertWikilinkEventDetail {
  noteId?: string;
  paneId?: 'main' | 'right';
  targetId?: string;
  title?: string;
  wikilinkMarkdown?: string;
}

export interface InlineCopilotContextSnapshot {
  selectedText: string;
  activeHeading?: string;
  surroundingExcerpt?: string;
}

const MAX_SURROUNDING_EXCERPT_CHARS = 600;

function extractContextFromMarkdownSource(markdown: string): {
  activeHeading?: string;
  surroundingExcerpt?: string;
} {
  const normalized = markdown.replace(/\r\n/g, '\n');
  let activeHeading: string | undefined;
  const contentParagraphs: string[] = [];

  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch?.[1]) {
      activeHeading = headingMatch[1].trim();
      continue;
    }
    contentParagraphs.push(trimmed);
  }

  const tailExcerpt = contentParagraphs.slice(-3).join('\n').slice(0, MAX_SURROUNDING_EXCERPT_CHARS).trim();
  return {
    ...(activeHeading ? { activeHeading } : {}),
    ...(tailExcerpt ? { surroundingExcerpt: tailExcerpt } : {}),
  };
}

/**
 * 从当前 ProseMirror 编辑器或源码草稿提取选区文本、所在章节标题与邻近段落上下文
 */
export function extractInlineCopilotContext(options: {
  editorApi: CrepeEditorApi | null;
  sourceMode?: boolean;
  sourceDraft?: string;
  fallbackSelectedText?: string;
}): InlineCopilotContextSnapshot {
  const domSelection =
    typeof window !== 'undefined' ? (window.getSelection()?.toString().trim() ?? '') : '';

  if (!options.sourceMode && options.editorApi) {
    try {
      const view = options.editorApi.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (view && !view.isDestroyed) {
        const { from, to, empty, $from } = view.state.selection;
        const pmSelected = !empty ? view.state.doc.textBetween(from, to, '\n\n').trim() : '';
        const selectedText = pmSelected || options.fallbackSelectedText?.trim() || domSelection;

        let activeHeading: string | undefined;
        const blocksNearCursor: string[] = [];
        view.state.doc.nodesBetween(0, view.state.doc.content.size, (node, pos) => {
          if (node.type.name === 'heading' && pos <= from) {
            const text = node.textContent.trim();
            if (text) activeHeading = text;
          }
          if (node.isTextblock && Math.abs(pos - $from.before(Math.max(1, $from.depth))) <= 800) {
            const text = node.textContent.trim();
            if (text) blocksNearCursor.push(text);
          }
          return true;
        });

        const currentParent = $from.parent.isTextblock ? $from.parent.textContent.trim() : '';
        const rawSurrounding = (blocksNearCursor.join('\n') || currentParent)
          .slice(0, MAX_SURROUNDING_EXCERPT_CHARS)
          .trim();

        return {
          selectedText,
          ...(activeHeading ? { activeHeading } : {}),
          ...(rawSurrounding ? { surroundingExcerpt: rawSurrounding } : {}),
        };
      }
    } catch {
      /* 编辑器尚未完成挂载或处于轻量测试替身态，回退至 Markdown 解析 */
    }
  }

  const rawMarkdown = options.sourceMode
    ? (options.sourceDraft ?? '')
    : (options.editorApi?.getMarkdown?.() ?? options.sourceDraft ?? '');
  const fallbackContext = extractContextFromMarkdownSource(rawMarkdown);
  const selectedText = options.fallbackSelectedText?.trim() || domSelection;

  return {
    selectedText,
    ...fallbackContext,
  };
}

/**
 * 在当前编辑器光标处插入内联 Markdown 片段（如课堂录音困惑点时间戳锚点），保留完整 Undo 栈
 */
export function insertMarkdownSnippetAtCursor(options: {
  editorApi: CrepeEditorApi | null;
  snippet: string;
  sourceMode?: boolean;
  sourceDraft?: string;
  onSourceChange?: (nextMarkdown: string) => void;
  onRichFallbackChange?: (nextMarkdown: string) => void;
}): boolean {
  const cleanSnippet = options.snippet.trim();
  if (!cleanSnippet) return false;

  if (options.sourceMode && options.onSourceChange) {
    const base = options.sourceDraft ?? '';
    const separator = base.length === 0 || base.endsWith('\n') ? '' : '\n';
    options.onSourceChange(`${base}${separator}${cleanSnippet}\n`);
    return true;
  }

  const crepe = options.editorApi?.getCrepe?.();
  if (crepe) {
    try {
      let inserted = false;
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        if (!view || view.isDestroyed) return;
        const parser = ctx.get(parserCtx);
        const parsedDoc = parser(cleanSnippet);
        if (!parsedDoc) return;

        const firstChild = parsedDoc.firstChild;
        let inlineContent =
          firstChild && firstChild.isTextblock ? firstChild.content : parsedDoc.content;

        const { from, $from } = view.state.selection;
        if ($from.parent.type.spec.code) {
          const tr = view.state.tr
            .insertText(cleanSnippet, from, view.state.selection.to)
            .scrollIntoView();
          view.dispatch(tr);
          view.focus();
          inserted = true;
          return;
        }
        if ($from.parent.isTextblock && $from.parentOffset > 0) {
          const prevChar = $from.parent.textBetween(
            Math.max(0, $from.parentOffset - 1),
            $from.parentOffset,
          );
          if (prevChar && !/\s/.test(prevChar)) {
            inlineContent = Fragment.from(view.state.schema.text(' ')).append(inlineContent);
          }
        }

        const tr = view.state.tr
          .replaceRange(from, view.state.selection.to, new Slice(inlineContent, 0, 0))
          .scrollIntoView();
        view.dispatch(tr);
        view.focus();
        inserted = true;
      });
      if (inserted) return true;
    } catch {
      /* ProseMirror 视图不可用时降级到全文追加 */
    }
  }

  if (options.editorApi) {
    const prev = options.editorApi.getMarkdown?.() ?? '';
    const trimmedPrev = prev.trimEnd();
    const next = trimmedPrev ? `${trimmedPrev}\n\n${cleanSnippet}\n` : `${cleanSnippet}\n`;
    options.editorApi.setMarkdown(next);
    options.onRichFallbackChange?.(next);
    return true;
  }

  return false;
}

/**
 * 组装面向伴随 Agent 的精准工具路由提示词
 */
export function buildCompanionAgentPrompt(payload: NoteInlineCopilotIntentPayload): string {
  const noteTargetLabel = payload.noteId ? `（目标笔记 ID: ${payload.noteId}）` : '';

  let executionDirective: string;
  if (payload.actionType === 'socratic') {
    executionDirective = [
      '【伴随执行协议】',
      '- 当前为苏格拉底启发式追问模式：请勿调用 note_replace 或 note_append 直接修改笔记正文；',
      '- 请围绕上述选中片段或上下文，在对话中提出 2 至 3 个由浅入深的启发式问题，定位潜在概念盲区并引导我自主推导。',
    ].join('\n');
  } else if (payload.suggestedOperation === 'append') {
    executionDirective = [
      `【伴随执行协议】${noteTargetLabel}`,
      '- 请优先调用本地伴随笔记工具 `note_append` 或 `note_replace` 将补充内容提交至当前笔记，使变更进入编辑器顶部的 AI Diff 审阅面板（受 OCC 乐观锁保护，供我逐块确认或微调）；',
      '- 严禁丢失原有的 Wikilink、块引用 ID（`^id`）、PDF 页码引用或 LaTeX 公式定界符。',
    ].join('\n');
  } else {
    executionDirective = [
      `【伴随执行协议】${noteTargetLabel}`,
      '- 请优先调用本地伴随笔记工具 `note_replace` 对目标段落提交原位改写建议，使变更进入编辑器顶部的 AI Diff 逐块审阅面板（OCC 乐观锁保护），切勿仅在聊天框中输出未落地的纯文本；',
      '- 严禁破坏原有的 Wikilink、块引用 ID（`^id`）、PDF 页码引用或 LaTeX 公式定界符。',
    ].join('\n');
  }

  return `${payload.composedPrompt}\n\n${executionDirective}`;
}

/**
 * 统一向伴随对话通道派发笔记上下文与结构化 Agent 指令
 */
export async function dispatchCompanionPromptToChat(options: {
  prompt: string;
  contextText?: string;
  noteId?: string;
  noteTitle?: string;
  activeHeading?: string;
  autoSend?: boolean;
}): Promise<boolean> {
  const cleanPrompt = options.prompt.trim();
  if (!cleanPrompt) return false;

  const trimmedContext = options.contextText?.trim() ?? '';
  if (trimmedContext && options.noteId) {
    try {
      const { selectionToChat } = await import('@/features/chat/context/selectionRef');
      await selectionToChat({
        text: trimmedContext,
        source: {
          kind: 'note',
          sourceId: options.noteId,
          title: options.noteTitle || undefined,
          locator: options.activeHeading ? `heading:${options.activeHeading}` : undefined,
        },
        silent: true,
      });
    } catch {
      /* 会话尚未初始化时不阻断 PREFILL_CHAT_INPUT 主指令派发 */
    }
  }

  if (workbenchBus.isEnabled()) {
    workbenchBus.launch({ typeId: 'chat', placement: { mode: 'beside' }, reason: 'command' });
  } else if (!isMobilePlatform()) {
    void openQuickAssistantWindow().catch(() => {});
  }

  dispatchAppEvent(APP_EVENTS.PREFILL_CHAT_INPUT, {
    content: cleanPrompt,
    autoSend: options.autoSend ?? true,
  });

  return true;
}

/**
 * 提交原位 Copilot 微指令或 6 大学术预设至伴随 Agent
 */
export async function dispatchInlineCopilotIntent(
  payload: NoteInlineCopilotIntentPayload,
  host: { noteId?: string; noteTitle?: string },
): Promise<boolean> {
  const enriched: NoteInlineCopilotIntentPayload = {
    ...payload,
    noteId: payload.noteId ?? host.noteId,
    noteTitle: payload.noteTitle ?? host.noteTitle,
  };
  const prompt = buildCompanionAgentPrompt(enriched);
  const ok = await dispatchCompanionPromptToChat({
    prompt,
    contextText: enriched.selectedText || enriched.surroundingExcerpt,
    noteId: enriched.noteId,
    noteTitle: enriched.noteTitle,
    activeHeading: enriched.activeHeading,
    autoSend: true,
  });

  if (ok) {
    dispatchTypedEvent(INLINE_COPILOT_SUBMITTED_EVENT, {
      payload: enriched,
      prompt,
    });
  }
  return ok;
}

function inferLectureAudioExt(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  if (lower.includes('ogg') || lower.includes('opus')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'webm';
}

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === 'function') {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
    }
    return btoa(chunks.join(''));
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const commaIdx = dataUrl.indexOf('base64,');
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 7) : dataUrl);
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取录音数据失败'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 归档课堂录音文件至当前笔记资产目录，重写待绑定 mediaref:// 锚点，并派发双流融合伴随指令
 */
export async function finalizeLectureRecordingAndSynthesize(options: {
  noteId?: string;
  noteTitle?: string;
  currentMarkdown: string;
  transcriptText?: string;
  result: LectureRecordingResult;
  applyBoundMarkdown: (nextMarkdown: string) => void | Promise<void>;
}): Promise<{
  assetId: string;
  persisted: boolean;
  boundMarkdown: string;
  prompt: string;
}> {
  const ext = inferLectureAudioExt(options.result.mimeType);
  const fallbackAssetId = `lecture-${options.result.sessionId}.${ext}`;
  let resolvedAssetId = fallbackAssetId;
  let persisted = false;

  const cleanNoteId = options.noteId?.trim() ?? '';
  if (cleanNoteId && options.result.audioBlob && options.result.audioBlob.size > 0) {
    try {
      const base64Data = await blobToBase64(options.result.audioBlob);
      if (base64Data) {
        const saved = await NotesAPI.saveAsset(cleanNoteId, base64Data, ext);
        if (saved?.relative_path) {
          resolvedAssetId = saved.relative_path.replace(/\\/g, '/');
          persisted = true;
        }
      }
    } catch (error) {
      showGlobalNotification(
        'warning',
        `录音资产本地归档失败（已保留时间轴锚点与融合指令）：${getErrorMessage(error)}`,
      );
    }
  }

  const boundMarkdown = bindPendingLectureMediaRefs(options.currentMarkdown, resolvedAssetId);
  if (boundMarkdown !== options.currentMarkdown) {
    await options.applyBoundMarkdown(boundMarkdown);
  }

  const durationSeconds = Math.max(1, Math.round((options.result.durationMs || 0) / 1000));
  const transcriptText =
    options.transcriptText?.trim() ||
    `（课堂原声已归档至资产 \`${resolvedAssetId}\`，录制时长 ${durationSeconds} 秒；请结合手敲提纲与困惑点时间轴完成双流补全）`;

  const baseSynthesisPrompt = buildLectureSynthesisPrompt({
    courseTitle: options.noteTitle,
    roughOutlineMarkdown: boundMarkdown,
    transcriptText,
    audioAssetId: resolvedAssetId,
    paragraphAnchors: options.result.paragraphAnchors,
    confusedSpots: options.result.confusedSpots,
  });

  const prompt = [
    baseSynthesisPrompt,
    '',
    `【伴随执行协议】${cleanNoteId ? `（目标笔记 ID: ${cleanNoteId}）` : ''}`,
    '- 请结合录音要点与上述时间轴锚点，优先调用本地笔记工具 `note_replace` 或 `note_append` 在对应困惑点与章节处补全讲义内容，使修改建议进入编辑器顶部的 AI Diff 审阅面板供我逐处确认。',
  ].join('\n');

  await dispatchCompanionPromptToChat({
    prompt,
    contextText: boundMarkdown.slice(0, 4000),
    noteId: cleanNoteId || undefined,
    noteTitle: options.noteTitle,
    autoSend: true,
  });

  dispatchTypedEvent(LECTURE_SYNTHESIS_DISPATCHED_EVENT, {
    noteId: cleanNoteId || undefined,
    assetId: resolvedAssetId,
    persisted,
    prompt,
  });

  return {
    assetId: resolvedAssetId,
    persisted,
    boundMarkdown,
    prompt,
  };
}

export function formatConflictCopyTimestamp(now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/**
 * 冲突保护「另存为冲突副本（Keep Both）」：将本地未保存草稿新建为独立副本笔记，不丢一字
 */
export async function saveConflictDraftAsCopy(options: {
  noteTitle?: string;
  fallbackTitle: string;
  action: NoteConflictAction;
  now?: Date;
}): Promise<{ copyNoteId: string; copyTitle: string }> {
  const baseTitle = options.noteTitle?.trim() || options.fallbackTitle;
  const copyTitle = `${baseTitle} (冲突副本 ${formatConflictCopyTimestamp(options.now)})`;
  const created = await notesDstuAdapter.createNote(copyTitle, options.action.mineContent);
  if (!created.ok) {
    throw new Error(created.error.message || '另存为冲突副本失败');
  }
  await refreshWikilinkNotesCache().catch(() => {});
  return {
    copyNoteId: created.value.id,
    copyTitle,
  };
}

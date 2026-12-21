/**
 * 笔记编辑器原位 AI 微指令（Inline Copilot）、课堂录音双流融合与冲突副本桥接层
 *
 * 设计目标：
 * - 将伴随 Agent 提示词编排、选区引用挂载、音频资产归档与冲突另存逻辑从 NotesCrepeEditor 抽离
 * - 引导伴随 Agent 优先调用本地笔记工具（note_replace / note_append）走 AIDiffPanel OCC 审阅闭环
 * - 对苏格拉底启发模式严格限制直接改写，改为对话式循序追问
 */

import { EditorView as CodeMirrorView } from '@codemirror/view';
import { editorViewCtx, parserCtx } from '@milkdown/kit/core';
import { Fragment, Slice } from '@milkdown/prose/model';
import type { CrepeEditorApi } from '@/components/crepe';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import { addAppEventListener, APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { dispatchTypedEvent } from '@/events/registry';
import type { ContextRef } from '@/features/chat/resources/types';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import i18n from '@/i18n';
import { getErrorMessage } from '@/utils/errorUtils';
import { NotesAPI } from '@/utils/notesApi';
import { extractFloatingTocHeadings } from './components/NoteFloatingToc';
import type { NoteInlineCopilotIntentPayload } from './components/NoteInlineCopilotBar';
import type { NoteConflictAction } from './hooks/useNoteConflict';
import {
  bindPendingLectureMediaRefs,
  buildLectureSynthesisPrompt,
  stripPendingLectureMediaRefs,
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

function excerptAround(text: string, offset: number): string {
  const start = Math.max(0, Math.min(
    offset - MAX_SURROUNDING_EXCERPT_CHARS / 2,
    text.length - MAX_SURROUNDING_EXCERPT_CHARS,
  ));
  return text.slice(start, start + MAX_SURROUNDING_EXCERPT_CHARS)
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
    .trim();
}

function markdownContext(markdown: string, from: number, selectedText: string): InlineCopilotContextSnapshot {
  const nextBreak = markdown.indexOf('\n', from);
  const end = nextBreak < 0 ? markdown.length : nextBreak;
  const start = markdown.lastIndexOf('\n', from - 1) + 1;
  const activeHeading = extractFloatingTocHeadings(markdown.slice(0, end)).at(-1)?.text;
  const surroundingExcerpt = excerptAround(markdown.slice(start, end), from - start);
  return { selectedText, activeHeading, surroundingExcerpt: surroundingExcerpt || undefined };
}

/** 选区必须属于当前编辑器。其他分栏、聊天或菜单的全局 DOM 选区不能作为兜底。 */
export function extractInlineCopilotContext(options: {
  editorApi: CrepeEditorApi | null;
  sourceMode?: boolean;
  sourceDraft?: string;
  fallbackSelectedText?: string;
}): InlineCopilotContextSnapshot {
  try {
    const view = options.editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
    if (view && !view.isDestroyed) {
      if (options.sourceMode) {
        // Source mode leaves this pane's rich editor mounted but hidden. CodeMirror
        // owns the complete selection even when most of it is outside its viewport.
        const editor = view.dom.closest('.notes-editor-content')
          ?.querySelector<HTMLElement>('.notes-source-editor .cm-editor');
        const state = editor && CodeMirrorView.findFromDOM(editor)?.state;
        if (state) {
          const { from, to } = state.selection.main;
          return markdownContext(state.sliceDoc(0, state.doc.lineAt(from).to), from, state.sliceDoc(from, to).trim());
        }
      } else {
        const { doc, selection: { from, to, empty, $from } } = view.state;
        const selectedText = empty ? '' : doc.textBetween(from, to, '\n\n').trim();
        let activeHeading: string | undefined;
        doc.nodesBetween(0, Math.min(from + 1, doc.content.size), (node) => {
          if (node.type.name === 'heading') activeHeading = node.textContent.trim() || activeHeading;
          return !node.isTextblock;
        });

        const current = $from.parent.isTextblock ? $from.parent.textContent : '';
        const surroundingExcerpt = current.trim()
          ? excerptAround(current, $from.parentOffset)
          : doc.textBetween(Math.max(0, from - 300), Math.min(doc.content.size, from + 300), '\n').trim();
        return { selectedText, activeHeading, surroundingExcerpt: surroundingExcerpt || undefined };
      }
    }
  } catch {
    // Mounting or detached view. Only use the host's own selection below.
  }

  const selectedText = options.fallbackSelectedText?.trim() ?? '';
  if (!selectedText) return { selectedText };
  let markdown = options.sourceDraft ?? '';
  if (!options.sourceMode) {
    try {
      markdown = options.editorApi?.getMarkdown?.() ?? markdown;
    } catch {
      return { selectedText };
    }
  }
  const from = markdown.indexOf(selectedText);
  if (from < 0 || from !== markdown.lastIndexOf(selectedText)) return { selectedText };
  return markdownContext(markdown, from, selectedText);
}

/**
 * 在当前编辑器光标处插入内联 Markdown 片段（如课堂录音困惑点时间戳锚点），保留完整 Undo 栈
 */
export function insertMarkdownSnippetAtCursor(options: {
  editorApi: CrepeEditorApi | null;
  snippet: string;
  outsideHeading?: boolean;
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
        if (options.outsideHeading && ($from.parent.type.name === 'heading' || $from.parent.type.spec.code)) {
          // The default selection on opening a note can land at the start of its heading.
          // Keep a lecture marker out of both the heading slug and literal code.
          const paragraph = view.state.schema.nodes.paragraph.create(null, inlineContent);
          view.dispatch(view.state.tr.insert($from.after(), paragraph).scrollIntoView());
          inserted = true;
          return;
        }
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
  const header = i18n.t('notes:inlineCopilot.companion.header', {
    defaultValue: '【协作审阅说明】',
  });
  const targetSuffix = payload.noteTitle?.trim()
    ? i18n.t('notes:inlineCopilot.companion.targetNote', {
        title: payload.noteTitle.trim(),
        defaultValue: `（当前笔记：${payload.noteTitle.trim()}）`,
      })
    : '';

  let executionDirective: string;
  if (payload.actionType === 'socratic') {
    executionDirective = [
      header,
      i18n.t('notes:inlineCopilot.companion.socraticNoRewrite', {
        defaultValue: '- 当前为启发式自检追问模式：请勿直接改动或覆盖当前笔记正文；',
      }),
      i18n.t('notes:inlineCopilot.companion.socraticGuide', {
        defaultValue:
          '- 请围绕上述选中片段或上下文，在对话中提出 2 至 3 个由浅入深的启发式问题，帮助我定位概念盲区并自主完成推导。',
      }),
    ].join('\n');
  } else if (payload.suggestedOperation === 'append') {
    executionDirective = [
      `${header}${targetSuffix}`,
      i18n.t('notes:inlineCopilot.companion.appendToReview', {
        defaultValue:
          '- 请将补充内容直接提交为当前笔记的新增建议，使其进入编辑器顶部的修改审阅面板供我逐处确认或微调；',
      }),
      i18n.t('notes:inlineCopilot.companion.preserveSyntax', {
        defaultValue:
          '- 严禁丢失或破坏原有的双链（[[...]]）、块引用标识（^id）、教材页码引用或 LaTeX 公式定界符。',
      }),
    ].join('\n');
  } else {
    executionDirective = [
      `${header}${targetSuffix}`,
      i18n.t('notes:inlineCopilot.companion.replaceToReview', {
        defaultValue:
          '- 请对目标段落直接提交原位改写建议，使其进入编辑器顶部的修改审阅面板供我逐处确认，切勿仅在对话中输出未落地的纯文本；',
      }),
      i18n.t('notes:inlineCopilot.companion.preserveSyntax', {
        defaultValue:
          '- 严禁丢失或破坏原有的双链（[[...]]）、块引用标识（^id）、教材页码引用或 LaTeX 公式定界符。',
      }),
    ].join('\n');
  }

  return `${payload.composedPrompt}\n\n${executionDirective}`;
}

// Only the latest preparation may request a new chat. Once handed off,
// pendingChatNavigation owns cancellation and confirms the visible composer.
let preparingCompanion: AbortController | undefined;

export async function dispatchCompanionPromptToChat(options: {
  prompt: string;
  contextText?: string;
  noteId?: string;
  noteTitle?: string;
  activeHeading?: string;
  autoSend?: boolean;
  signal?: AbortSignal;
}): Promise<boolean> {
  // textarea.value normalizes CRLF and CR. Keep the selection resource verbatim.
  const content = options.prompt.trim().replace(/\r\n?/g, '\n');
  if (!content || options.signal?.aborted || typeof window === 'undefined') return false;

  preparingCompanion?.abort();
  const controller = new AbortController();
  preparingCompanion = controller;
  const { signal } = controller;
  const cancel = () => controller.abort();
  const space = useStudySpaceStore.getState().activeSpaceId;
  // A cold navigation can supersede the request before a new session id exists.
  const cancelPreparation = () => {
    if (preparingCompanion === controller) cancel();
  };
  const stopNewChat = addAppEventListener(APP_EVENTS.CHAT_NEW_SESSION, cancelPreparation);
  const stopNavigation = addAppEventListener(APP_EVENTS.NAVIGATE_TO_SESSION, cancelPreparation);
  let unsubscribe: (() => void) | undefined;
  const unwatchSpace = useStudySpaceStore.subscribe(state => {
    if (state.activeSpaceId !== space) cancel();
  });
  options.signal?.addEventListener('abort', cancel, { once: true });
  // Also bound snapshot creation and the case where there is no App shell.
  const timer = setTimeout(cancel, 30_000);
  const cancelled = new Promise<false>(resolve => {
    signal.addEventListener('abort', () => resolve(false), { once: true });
  });

  try {
    // Opening an editor should not start chat. Navigation, cancellation and the
    // timeout above also apply while the chat module is being loaded.
    const chat = await Promise.race([cancelled, import('@/features/chat')]);
    if (!chat || signal.aborted) return false;
    const { sessionManager, createSelectionRef } = chat;
    const currentId = sessionManager.getCurrentSessionId();
    unsubscribe = sessionManager.subscribe(event => {
      if (event.type === 'current-session-changed' && sessionManager.getCurrentSessionId() !== currentId) {
        cancelPreparation();
      }
    });
    const text = options.contextText?.trim();
    const sourceId = options.noteId?.trim();
    let ref: ContextRef | undefined;
    if (text && sourceId) {
      // Creating a snapshot does not touch a composer. selectionToChat would
      // attach to the current draft before we know which chat will receive it.
      const snapshot = await Promise.race([cancelled, createSelectionRef({
        text,
        source: {
          kind: 'note', sourceId,
          title: options.noteTitle?.trim() || undefined,
          locator: options.activeHeading ? `heading:${options.activeHeading}` : undefined,
        },
      })]);
      if (!snapshot || !snapshot.resourceId || !snapshot.hash) return false;
      ref = snapshot;
    }
    if (signal.aborted) return false;
    preparingCompanion = undefined;

    // The App opens the appropriate chat window. InputBarUI acknowledges
    // synchronously for the current session and exact textarea value.
    return await new Promise<boolean>(resolve => {
      signal.addEventListener('abort', () => resolve(false), { once: true });
      dispatchAppEvent(APP_EVENTS.PREFILL_CHAT_INPUT, {
        content,
        newSession: true,
        autoSend: options.autoSend ?? false,
        signal,
        onPrefillResult(ok, id?: string) {
          if (signal.aborted) return;
          const store = ok && id && sessionManager.getCurrentSessionId() === id ? sessionManager.peek(id) : undefined;
          const accepted = !!store && store.getState().inputValue === content;
          if (accepted && ref) store.getState().addContextRef(ref);
          resolve(accepted);
          // Expire the event synchronously. A second receiver must not reuse
          // this callback for another draft, even one with identical text.
          controller.abort();
        },
      });
    });
  } catch {
    return false;
  } finally {
    if (preparingCompanion === controller) preparingCompanion = undefined;
    clearTimeout(timer);
    stopNewChat();
    stopNavigation();
    unsubscribe?.();
    unwatchSpace();
    options.signal?.removeEventListener('abort', cancel);
  }
}

/**
 * 提交原位 Copilot 微指令或 6 大学术预设至伴随 Agent
 */
export async function dispatchInlineCopilotIntent(
  payload: NoteInlineCopilotIntentPayload,
  host: { noteId?: string; noteTitle?: string },
): Promise<boolean> {
  if (host.noteId && payload.noteId && host.noteId !== payload.noteId) return false;
  const { signal, ...intent } = payload;
  const enriched: NoteInlineCopilotIntentPayload = {
    ...intent,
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
    signal,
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

export function inferLectureAudioExt(mimeType: string): string {
  // "audio/webm;codecs=opus" is WebM. Opus describes the codec, not the container.
  const lower = mimeType.split(';')[0].trim().toLowerCase();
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
    reader.onerror = () =>
      reject(
        reader.error ??
          new Error(
            i18n.t('notes:lectureRecorder.errors.readAudioFailed', {
              defaultValue: '读取录音数据失败',
            }),
          ),
      );
    reader.readAsDataURL(blob);
  });
}

export interface LectureRecordingSynthesisReceipt {
  ok: boolean;
  savedAsset: boolean;
  persisted: boolean;
  assetId: string;
  assetUrl: string;
  boundMarkdown: string;
  prompt: string;
  error?: string;
}

/**
 * 归档课堂录音文件至当前笔记资产目录：
 * - `NotesAPI.saveAsset` 失败、缺少有效 `noteId` 或未返回有效 `relative_path` 时，严禁吞错返回伪成功，
 *   必须以 `showGlobalNotification('error', getErrorMessage(err))` 明确报错并返回 `{ ok: false, savedAsset: false }`；
 * - 严禁在未拿到有效 `assetUrl` 时将 `mediaref://pending-lecture-audio` 临时占位死链写回正式正文。
 */
export async function finalizeLectureRecordingAndSynthesize(options: {
  noteId?: string;
  noteTitle?: string;
  currentMarkdown: string;
  transcriptText?: string;
  result: LectureRecordingResult;
  applyBoundMarkdown: (nextMarkdown: string) => void | Promise<void>;
}): Promise<LectureRecordingSynthesisReceipt> {
  const ext = inferLectureAudioExt(options.result.mimeType);
  let resolvedAssetId = '';
  let persisted = false;

  const cleanNoteId = options.noteId?.trim() ?? '';
  const hasAudioBlob = Boolean(options.result.audioBlob && options.result.audioBlob.size > 0);

  if (hasAudioBlob) {
    if (!cleanNoteId) {
      const errMsg = i18n.t('notes:lectureRecorder.errors.missingNoteId', {
        defaultValue: '当前笔记尚未创建完成，无法保存课堂录音文件。',
      });
      const sanitizedMarkdown = stripPendingLectureMediaRefs(options.currentMarkdown);
      if (sanitizedMarkdown !== options.currentMarkdown) {
        await options.applyBoundMarkdown(sanitizedMarkdown);
      }
      showGlobalNotification('error', errMsg);
      return {
        ok: false,
        savedAsset: false,
        persisted: false,
        assetId: '',
        assetUrl: '',
        boundMarkdown: sanitizedMarkdown,
        prompt: '',
        error: errMsg,
      };
    }

    try {
      const base64Data = await blobToBase64(options.result.audioBlob!);
      if (!base64Data) {
        throw new Error(
          i18n.t('notes:lectureRecorder.errors.readAudioFailed', {
            defaultValue: '读取录音数据失败',
          }),
        );
      }
      const saved = await NotesAPI.saveAsset(cleanNoteId, base64Data, ext);
      const rawRelativePath = saved?.relative_path?.trim() ?? '';
      if (!rawRelativePath) {
        throw new Error(
          i18n.t('notes:lectureRecorder.errors.saveAssetEmpty', {
            defaultValue: '课堂录音保存未返回有效文件路径。',
          }),
        );
      }
      resolvedAssetId = rawRelativePath.replace(/\\/g, '/');
      persisted = true;
    } catch (error) {
      const errMsg = getErrorMessage(error);
      const sanitizedMarkdown = stripPendingLectureMediaRefs(options.currentMarkdown);
      if (sanitizedMarkdown !== options.currentMarkdown) {
        await options.applyBoundMarkdown(sanitizedMarkdown);
      }
      showGlobalNotification('error', errMsg);
      return {
        ok: false,
        savedAsset: false,
        persisted: false,
        assetId: '',
        assetUrl: '',
        boundMarkdown: sanitizedMarkdown,
        prompt: '',
        error: errMsg,
      };
    }
  }

  // 仅在音频资产已确认落盘且拿到有效 assetUrl 时才绑定 mediaref://，否则彻底剥离任何临时 pending-lecture-audio 占位
  const boundMarkdown =
    persisted && resolvedAssetId
      ? bindPendingLectureMediaRefs(
          options.currentMarkdown,
          resolvedAssetId,
          options.result.confusedSpots,
        )
      : stripPendingLectureMediaRefs(options.currentMarkdown);
  if (boundMarkdown !== options.currentMarkdown) {
    await options.applyBoundMarkdown(boundMarkdown);
  }

  const durationSeconds = Math.max(1, Math.round((options.result.durationMs || 0) / 1000));
  const realTranscript = options.transcriptText?.trim() ?? '';

  const baseSynthesisPrompt = buildLectureSynthesisPrompt({
    courseTitle: options.noteTitle,
    roughOutlineMarkdown: boundMarkdown,
    transcriptText: realTranscript,
    audioAssetId: persisted ? resolvedAssetId : undefined,
    durationSeconds: persisted ? durationSeconds : undefined,
    paragraphAnchors: options.result.paragraphAnchors,
    confusedSpots: options.result.confusedSpots,
  });

  const companionHeader = i18n.t('notes:inlineCopilot.companion.header', {
    defaultValue: '【协作审阅说明】',
  });
  const companionDirective = i18n.t('notes:lectureRecorder.synthesis.companionDirective', {
    defaultValue:
      '请围绕上述提纲与困惑点时间轴生成补充修改建议，并直接提交至当前笔记的修改审阅面板供我逐处确认，保留文中已有的录音回跳链接。',
  });

  const prompt = [
    baseSynthesisPrompt,
    '',
    companionHeader,
    `- ${companionDirective}`,
  ].join('\n');

  const dispatched = await dispatchCompanionPromptToChat({
    prompt,
    contextText: boundMarkdown.slice(0, 4000),
    noteId: cleanNoteId || undefined,
    noteTitle: options.noteTitle,
    autoSend: true,
  });

  if (dispatched) dispatchTypedEvent(LECTURE_SYNTHESIS_DISPATCHED_EVENT, {
    noteId: cleanNoteId || undefined,
    assetId: resolvedAssetId,
    persisted,
    prompt,
  });

  return {
    ok: dispatched,
    ...(!dispatched && { error: i18n.t('notes:inlineCopilot.submitRejected') }),
    savedAsset: persisted,
    persisted,
    assetId: resolvedAssetId,
    assetUrl: resolvedAssetId,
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
  const timestamp = formatConflictCopyTimestamp(options.now);
  const copyTitle = i18n.t('notes:conflict.copyTitleFormat', {
    title: baseTitle,
    timestamp,
    defaultValue: `${baseTitle} (冲突副本 ${timestamp})`,
  });
  const created = await notesDstuAdapter.createNote(copyTitle, options.action.mineContent);
  if (!created.ok) {
    throw new Error(
      created.error.message ||
        i18n.t('notes:conflict.saveCopyFailed', {
          defaultValue: '另存为冲突副本失败',
        }),
    );
  }
  await refreshWikilinkNotesCache().catch(() => {});
  return {
    copyNoteId: created.value.id,
    copyTitle,
  };
}

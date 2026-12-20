/** 卡片只允许撤回自己的待审建议，或回滚自己的栈顶检查点。 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotesEditActionHandlers } from '@/features/generative-ui/handlers/notesEditActionHandlers';
import type { GenerativeActionUndoFn } from '@/features/generative-ui/types';
import { useAIReview } from '@/features/notes/aiReview';
import { aiReviewSessionKey, storeAIReviewSession } from '@/features/notes/aiReviewModel';
import { notesReviewStateService } from '@/features/notes/aiReviewPersistence';
import type { FullDocumentApi, FullDocumentSnapshot } from '@/features/notes/fullDocument';
import { getNoteAIEditControl } from '@/shared/notes/aiEditControlRegistry';

vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: vi.fn() }));

const SUGGESTION = {
  noteId: 'note-undo-1',
  operation: 'append' as const,
  content: 'AI 追加的段落',
};
const LABELS = { applyEdit: '应用', dismissSuggestion: '忽略' };
const ORIGINAL = '学习笔记原文';
const APPENDED = `${ORIGINAL}\n\n${SUGGESTION.content}`;
const UNAVAILABLE = 'generativeUi:notes.edit_undo_unavailable';

beforeEach(() => {
  vi.spyOn(notesReviewStateService, 'list').mockResolvedValue([]);
  vi.spyOn(notesReviewStateService, 'put').mockImplementation(async (record, revision) => ({
    ...record, revision: (revision ?? 0) + 1,
  }));
  vi.spyOn(notesReviewStateService, 'delete').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  storeAIReviewSession(aiReviewSessionKey(SUGGESTION.noteId), null);
  vi.restoreAllMocks();
});

// 只替代正文存储，认领、按 requestId 注册和撤销均经编辑器实际使用的 hook。
function mountEditor() {
  const document = { noteId: SUGGESTION.noteId, markdown: ORIGINAL, revision: 1 };
  const getFullDocument = () => ({ ...document });
  const replaceFullDocument = vi.fn(async (markdown: string, baseline: FullDocumentSnapshot) => {
    expect(baseline).toEqual(document);
    document.markdown = markdown;
    document.revision++;
    return getFullDocument();
  });
  const editorApi = { getFullDocument, replaceFullDocument } as unknown as FullDocumentApi;
  const hook = renderHook(() => useAIReview({ noteId: SUGGESTION.noteId, editorApi }));
  return { ...hook, document, replaceFullDocument };
}

async function apply(onSettled?: () => void) {
  const handlers = createNotesEditActionHandlers(SUGGESTION, LABELS, { onSettled });
  let undo!: GenerativeActionUndoFn;
  await act(async () => {
    const result = await handlers['apply-note-edit'].handler();
    if (!result?.undo) throw new Error('认领成功后必须返回 undo');
    undo = result.undo;
  });
  return undo;
}

describe('apply-note-edit undo（两态语义）', () => {
  it('挂载前不能认领，挂载后 handler 返回 undo', async () => {
    await expect(apply()).rejects.toThrow('generativeUi:notes.edit_dispatch_unclaimed');
    const { result } = mountEditor();
    expect(typeof await apply()).toBe('function');
    expect(result.current.session?.candidate).toBe(APPENDED);
  });

  it('未采纳时只撤回当前建议，正文和检查点不变', async () => {
    const { result, document, replaceFullDocument } = mountEditor();
    const settled = vi.fn();
    const undo = await apply(settled);
    expect(getNoteAIEditControl(SUGGESTION.noteId)?.hasPendingSuggestion()).toBe(true);
    await act(async () => { await undo(); });
    expect(settled).toHaveBeenCalledTimes(1);
    expect(result.current.session).toBeNull();
    expect(result.current.checkpoints).toEqual([]);
    expect(replaceFullDocument).not.toHaveBeenCalled();
    expect(document.markdown).toBe(ORIGINAL);
  });

  it('已采纳时只回滚本次请求的栈顶检查点', async () => {
    const { result, document, replaceFullDocument } = mountEditor();
    const settled = vi.fn();
    const undo = await apply(settled);
    const requestId = result.current.session?.request.requestId;
    expect(requestId).toBeTruthy();
    await act(async () => { await result.current.handleAccept(); });
    expect(document.markdown).toBe(APPENDED);
    expect(result.current.session).toBeNull();
    expect(result.current.checkpoint).toMatchObject({ requestId, originalContent: ORIGINAL });
    await act(async () => { await undo(); });
    expect(document.markdown).toBe(ORIGINAL);
    expect(result.current.checkpoints).toEqual([]);
    expect(replaceFullDocument).toHaveBeenCalledTimes(2);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('卸载后解除注册，卡片明确提示无法撤销', async () => {
    const { unmount, replaceFullDocument } = mountEditor();
    const undo = await apply();
    unmount();
    expect(getNoteAIEditControl(SUGGESTION.noteId)).toBeNull();
    await expect(undo()).rejects.toThrow(UNAVAILABLE);
    expect(replaceFullDocument).not.toHaveBeenCalled();
  });

  it('旧卡片不能撤回内容相同的新建议，也不能回滚新检查点', async () => {
    const { result, document, replaceFullDocument } = mountEditor();
    const oldUndo = await apply();
    await act(async () => { await oldUndo(); });
    await apply();
    const requestId = result.current.session?.request.requestId;
    await expect(oldUndo()).rejects.toThrow(UNAVAILABLE);
    expect(result.current.session?.request.requestId).toBe(requestId);
    await act(async () => { await result.current.handleAccept(); });
    await expect(oldUndo()).rejects.toThrow(UNAVAILABLE);
    expect(result.current.checkpoint?.requestId).toBe(requestId);
    expect(document.markdown).toBe(APPENDED);
    expect(replaceFullDocument).toHaveBeenCalledTimes(1);
  });

  it('采纳后正文已被用户修改，撤销不得覆盖新内容', async () => {
    const { result, document, replaceFullDocument } = mountEditor();
    const undo = await apply();
    await act(async () => { await result.current.handleAccept(); });
    document.markdown = '学生后续补充';
    document.revision++;
    await act(async () => { await expect(undo()).rejects.toThrow(UNAVAILABLE); });
    expect(document.markdown).toBe('学生后续补充');
    expect(result.current.checkpoint?.stale).toBe(true);
    expect(replaceFullDocument).toHaveBeenCalledTimes(1);
  });
});

/**
 * Notes 写入 HITL action handlers — 经 canvas:ai-edit-request 建议通道，不直写后端。
 */

import i18n from '@/i18n';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { CanvasEditOperation } from '@/features/notes/hooks/useAIEditState';
import { getNoteAIEditControl } from '@/shared/notes/aiEditControlRegistry';
import type { GenerativeActionDefinition } from '../types';
import {
  createCanvasEditRequestId,
  dispatchCanvasAIEditRequest,
  type CanvasAIEditDispatchResult,
} from '../utils/dispatchCanvasAIEditRequest';

export interface NoteEditSuggestionPayload {
  noteId: string;
  operation: CanvasEditOperation;
  content?: string;
  search?: string;
  replace?: string;
  section?: string;
  targetWindowId?: string;
}

export interface NotesEditActionLabels {
  applyEdit: string;
  dismissSuggestion: string;
}

export interface NotesEditActionCallbacks {
  onApplyDispatched?: (result: CanvasAIEditDispatchResult) => void;
  onDismiss?: () => void;
  onSettled?: () => void;
}

export function createNotesEditActionHandlers(
  suggestion: NoteEditSuggestionPayload,
  labels: NotesEditActionLabels,
  callbacks?: NotesEditActionCallbacks,
): Record<string, GenerativeActionDefinition> {
  const handlers: Record<string, GenerativeActionDefinition> = {
    'apply-note-edit': {
      id: 'apply-note-edit',
      label: labels.applyEdit,
      // 派发 canvas:ai-edit-request 仅在目标笔记中打开非破坏性的 Diff 审阅面板，
      // 真正写入仅在用户在 Diff 面板内显式点击「采纳/全部采纳」后才发生；
      // 因此无需前置通用「不可逆操作」二次确认弹窗。
      riskLevel: 'low',
      skipPreExecuteConfirm: true,
      handler: async () => {
        const requestId = createCanvasEditRequestId('gen-ui-note');
        const result = dispatchCanvasAIEditRequest(
          {
            requestId,
            noteId: suggestion.noteId,
            targetWindowId: suggestion.targetWindowId,
            operation: suggestion.operation,
            content: suggestion.content,
            search: suggestion.search,
            replace: suggestion.replace,
            section: suggestion.section,
          },
          { onSettled: callbacks?.onSettled },
        );
        callbacks?.onApplyDispatched?.(result);

        // P2 人机双写 #4：undo 两态语义——dispatch 即 resolve、undoStack 当即
        // 入栈，而用户 accept 在其后。undo 时按当下状态分流：
        //   未 accept（建议仍 pending）→ 撤回建议（reject）；
        //   已 accept → checkpoint 栈顶回滚（经 aiEditControlRegistry 通道）。
        if (!result.claimed) {
          throw new Error(
            result.reason ||
              String(
                i18n.t('generativeUi:notes.edit_dispatch_unclaimed', {
                  defaultValue: '没有匹配的笔记编辑器认领建议',
                }),
              ),
          );
        }
        return {
          undo: async () => {
            const control = getNoteAIEditControl(suggestion.noteId);
            if (!(await control?.undoSuggestion?.(requestId))) {
              throw new Error(String(i18n.t('generativeUi:notes.edit_undo_unavailable', {
                defaultValue: '无法从此卡片撤销，请打开原笔记检查建议和编辑记录。',
              })));
            }
          },
        };
      },
    },
  };

  handlers['dismiss-note-suggestion'] = {
    id: 'dismiss-note-suggestion',
    label: labels.dismissSuggestion,
    riskLevel: 'low',
    handler: async () => {
      if (callbacks?.onDismiss) {
        callbacks.onDismiss();
        return;
      }
      showGlobalNotification('info', labels.dismissSuggestion);
    },
  };

  return handlers;
}

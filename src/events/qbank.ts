/** Question bank events and the editor focus guard shared by exam views and the workbench. */
export interface QbankFocusResult {
  handled: boolean;
  previousQuestionId: string | null;
}

export interface QbankFocusEventDetail {
  questionId: string;
  /** Optional reader instance target, used by embedded relation previews. */
  targetScopeId?: string;
  /** Restricts a workbench activation to the currently mounted exam resource. */
  targetResourceId?: string;
  acknowledge?: (result: QbankFocusResult) => void;
}

/** ExamContentView 监听：域变更后刷新本地题目列表 */
export const QBANK_REFRESH_EVENT = 'qbank:refresh';

/** ExamContentView owns its questions locally, so OS actions use this bridge. */
export const QBANK_CONTROL_EVENT = 'qbank:control';

export type QbankControlAction =
  | 'nextQuestion'
  | 'previousQuestion'
  | 'setFilters'
  | 'resetFilters'
  | 'setPracticeMode'
  | 'hydratePracticeSession';

export interface QbankControlResult {
  handled: boolean;
  code?: string;
  hint?: string;
  currentQuestionId?: string | null;
  acknowledged?: boolean;
  hydratedSessionId?: string;
  practiceMode?: 'timed' | 'mock_exam' | 'daily';
}

export interface QbankControlEventDetail {
  targetResourceId?: string;
  action: QbankControlAction;
  payload?: unknown;
  acknowledge?: (result: QbankControlResult) => void;
}

/**
 * store 无独立「行内编辑」字段；以题库编辑区内的真实可编辑焦点为准。
 * 不能把 Chat/搜索等其他模块的 input 误判为题库 hot。
 */
export function isQbankInlineEditorActive(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  if (!el || !(el instanceof HTMLElement)) return false;
  const scope = el.closest(
    '[data-question-inline-editor], [data-agent-qbank-editor]',
  );
  if (!scope) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable) return true;
  return Boolean(el.closest('[contenteditable="true"]'));
}

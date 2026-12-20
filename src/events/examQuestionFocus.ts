import { APP_EVENTS, dispatchAppEvent, dispatchTypedEvent } from '@/events';

export const QBANK_FOCUS_EVENT = 'qbank:focus-question';
const PENDING_EXAM_QUESTION_FOCUS_KEY = 'learningHub.pendingExamQuestionFocus';
const PENDING_EXAM_QUESTION_FOCUS_TTL_MS = 60_000;

export interface PendingExamQuestionFocus {
  examId: string;
  questionId: string;
  at: number;
  browseOnly?: boolean;
  acknowledge?: (handled: boolean) => void;
}

let inMemoryPendingFocus: PendingExamQuestionFocus | null = null;

export function setPendingExamQuestionFocus(examId: string, questionId: string, browseOnly: boolean, acknowledge: (handled: boolean) => void): void {
  const entry: PendingExamQuestionFocus = { examId, questionId, at: Date.now(), browseOnly };
  inMemoryPendingFocus = { ...entry, acknowledge };
  try {
    sessionStorage.setItem(PENDING_EXAM_QUESTION_FOCUS_KEY, JSON.stringify(entry));
  } catch {
    /* sessionStorage unavailable */
  }
}

export function clearPendingExamQuestionFocus(examId?: string, questionId?: string): void {
  if (
    inMemoryPendingFocus &&
    (!examId || inMemoryPendingFocus.examId === examId) &&
    (!questionId || inMemoryPendingFocus.questionId === questionId)
  ) {
    inMemoryPendingFocus = null;
  }
  try {
    const raw = sessionStorage.getItem(PENDING_EXAM_QUESTION_FOCUS_KEY);
    if (!raw) return;
    if (!examId && !questionId) {
      sessionStorage.removeItem(PENDING_EXAM_QUESTION_FOCUS_KEY);
      return;
    }
    const parsed = JSON.parse(raw) as Partial<PendingExamQuestionFocus>;
    if (
      (!examId || parsed.examId === examId) &&
      (!questionId || parsed.questionId === questionId)
    ) {
      sessionStorage.removeItem(PENDING_EXAM_QUESTION_FOCUS_KEY);
    }
  } catch {
    /* ignore */
  }
}

export function peekPendingExamQuestionFocus(examId: string): PendingExamQuestionFocus | null {
  const now = Date.now();
  let entry = inMemoryPendingFocus;
  if (!entry) {
    try {
      const raw = sessionStorage.getItem(PENDING_EXAM_QUESTION_FOCUS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PendingExamQuestionFocus>;
        if (
          typeof parsed.examId === 'string' &&
          typeof parsed.questionId === 'string' &&
          typeof parsed.at === 'number'
        ) {
          entry = { examId: parsed.examId, questionId: parsed.questionId, at: parsed.at, browseOnly: parsed.browseOnly === true };
          inMemoryPendingFocus = entry;
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (!entry) return null;
  if (now - entry.at > PENDING_EXAM_QUESTION_FOCUS_TTL_MS) {
    clearPendingExamQuestionFocus();
    return null;
  }
  return entry.examId === examId ? entry : null;
}

/** 题目集冷打开时题目还在加载，按这些时刻重发定位，收到 handled 即停 */
const FOCUS_RETRY_DELAYS_MS = [250, 600, 1200, 2000, 3200, 5000];

export function openQuestionInExam(examId: string, questionId: string, browseOnly = false): Promise<boolean> {
  return new Promise(resolve => {
    let finished = false;
    const finish = (handled: boolean) => {
      if (finished) return;
      finished = true;
      if (inMemoryPendingFocus?.acknowledge === finish) clearPendingExamQuestionFocus(examId, questionId);
      resolve(handled);
    };
    setPendingExamQuestionFocus(examId, questionId, browseOnly, finish);
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, {
      view: 'learning-hub', openResource: '/' + examId,
    });
    for (const delay of FOCUS_RETRY_DELAYS_MS) {
      window.setTimeout(() => {
        if (finished) return;
        // Another source was opened while this exam was loading.
        if (inMemoryPendingFocus?.acknowledge !== finish) {
          finish(false);
          return;
        }
        dispatchTypedEvent(QBANK_FOCUS_EVENT, {
          questionId,
          targetResourceId: examId,
          browseOnly,
          acknowledge: (result: { handled: boolean }) => {
            if (result.handled) finish(true);
          },
        });
      }, delay);
    }
    window.setTimeout(() => finish(false), FOCUS_RETRY_DELAYS_MS[FOCUS_RETRY_DELAYS_MS.length - 1] + 500);
  });
}

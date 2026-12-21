import { invoke } from '@tauri-apps/api/core';
import type { Question } from '@/api/questionBankApi';
import type { Question as StoredQuestion } from '@/stores/questionBankStore';
import { matchesPracticeSource } from './practiceSource';

// Older questions store these values with or without the 错因: prefix.
// Other tags, including custom 错因: labels, belong to the user.
export const ERROR_ATTRIBUTION_REASONS = ['概念不清', '计算失误', '审题遗漏', '公式记错'] as const;
export type ErrorReason = (typeof ERROR_ATTRIBUTION_REASONS)[number];

function asReason(tag: string) {
  return ERROR_ATTRIBUTION_REASONS.find(reason => tag === reason || tag === `错因:${reason}`);
}

export function errorReason(tags: readonly string[] = []): ErrorReason | null {
  for (const tag of tags) {
    const reason = asReason(tag);
    if (reason) return reason;
  }
  return null;
}

type Change = { favorite: boolean } | { previous: ErrorReason | null; reason: ErrorReason | null };

// Only write the intended field at the revision whose content we checked.
// A lost response can mean a committed write. Confirm by reading, never by
// toggling again or replaying a stale tag array.
export async function saveQuestionMetadata(question: Question, examId: string, change: Change) {
  const read = async () => {
    const live = await invoke<StoredQuestion | null>('qbank_get_question', { questionId: question.id });
    if (!matchesPracticeSource(question, examId, live)) return null;
    if ('reason' in change && change.reason && question.isCorrect === false && live.is_correct === true) return null;
    return live;
  };
  const matches = (live: StoredQuestion) => 'favorite' in change
    ? live.is_favorite === change.favorite : errorReason(live.tags) === change.reason;
  const live = await read();
  if (!live) return { source: null, saved: false };
  if (matches(live)) return { source: live, saved: true };
  if (!live.updated_at || ('reason' in change && errorReason(live.tags) !== change.previous)) {
    return { source: live, saved: false };
  }
  const patch = 'favorite' in change
    ? { is_favorite: change.favorite }
    : { tags: [
      ...live.tags.filter(tag => !asReason(tag)),
      ...(change.reason ? [`错因:${change.reason}`] : []),
    ] };
  let source: StoredQuestion | null;
  try {
    source = await invoke<StoredQuestion>('qbank_update_question', {
      request: {
        question_id: question.id,
        params: { ...patch, expected_updated_at: live.updated_at },
        record_history: false,
      },
    });
    if (!matchesPracticeSource(question, examId, source)) source = null;
  } catch {
    source = await read();
  }
  return { source, saved: !!source && matches(source) };
}

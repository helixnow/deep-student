import type { PracticeAttempt } from '@/api/practiceApi';

// The host already persisted the attachments. Keep only their references and the
// excluded answer text here, never a second copy of the graded paper.
export interface UngradedEdit {
  index: number;
  answer: string;
}

const key = (id: string) => `qbank.ungraded.v1.${id}`;

export function hasUngradedDraft(id: string, scope: string) {
  try {
    const stored = JSON.parse(localStorage.getItem(key(id)) ?? 'null');
    return stored?.scope === scope && Array.isArray(stored.edits) && stored.edits.length > 0;
  } catch {
    return false;
  }
}

export function saveUngradedDraft(attempt: PracticeAttempt, edits: UngradedEdit[]): void {
  const snapshot = {
    scope: attempt.scope_id,
    created: attempt.created_at,
    submitted: attempt.submitted_at,
    device: attempt.origin_device_id,
    edits: edits.map(({ index, ...rest }) => ({ ...rest, question: attempt.questions[index].id })),
  };
  localStorage.setItem(key(attempt.id), JSON.stringify(snapshot));
}

export function readUngradedDraft(attempt: PracticeAttempt): UngradedEdit[] {
  try {
    const stored = JSON.parse(localStorage.getItem(key(attempt.id)) ?? 'null');
    if (stored?.scope !== attempt.scope_id || stored.created !== attempt.created_at ||
        !Array.isArray(stored.edits)) return [];
    if (stored.submitted !== attempt.submitted_at || stored.device !== attempt.origin_device_id) return [];
    const restored: UngradedEdit[] = [];
    for (const edit of stored.edits) {
      if (typeof edit?.answer !== 'string') continue;
      const index = attempt.questions.findIndex(q => q.id === edit.question);
      if (index !== -1) restored.push({ index, answer: edit.answer });
    }
    return restored;
  } catch {
    // A broken local copy must not prevent opening the official result.
    return [];
  }
}

export function removeUngradedDraft(id: string): void {
  localStorage.removeItem(key(id));
}

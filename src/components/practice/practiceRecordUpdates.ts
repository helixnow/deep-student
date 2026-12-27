import { useEffect, useReducer } from 'react';
import { onPracticeSubmitted, type PracticeAttempt } from '@/api/practiceApi';

type RecordScope = Pick<PracticeAttempt, 'scope_id' | 'paper_id'>;
const gradeListeners = new Set<(scope: RecordScope) => void>();

// A manual grade updates an existing attempt without another submission.
export function notifyPracticeGraded(scope: RecordScope) {
  for (const listener of gradeListeners) listener(scope);
}

export function usePracticeRecordRevision(scopeId: string, paperId?: string) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const unsubscribe = onPracticeSubmitted(scopeId, refresh);
    const onGrade = (scope: RecordScope) => {
      if (scope.scope_id === scopeId && (!paperId || scope.paper_id === paperId)) refresh();
    };
    gradeListeners.add(onGrade);
    return () => {
      gradeListeners.delete(onGrade);
      unsubscribe();
    };
  }, [scopeId, paperId]);
  return [revision, refresh] as const;
}

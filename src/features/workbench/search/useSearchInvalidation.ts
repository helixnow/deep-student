import { useEffect, useState } from 'react';
import { useSearchInvalidation as useSearchRevisions } from '@/hooks/useSearchInvalidation';

/** AppsPanel combines files and flashcards in one provider and queries chat separately. */
export function useSearchInvalidation(enabled: boolean) {
  const current = useSearchRevisions({ sessions: enabled, files: enabled, flashcards: enabled });
  const [applied, setApplied] = useState(current);
  useEffect(() => { setApplied(current); }, [current]);

  if (current.files !== applied.files || current.flashcards !== applied.flashcards) return 'all';
  return current.sessions !== applied.sessions ? 'chat' : null;
}

import { useEffect, useState } from 'react';
import { formatLocalDateKey, msUntilNextLocalMidnight } from '@/shared/utils/localDate';
import { registerEventEntries } from './useEventRegistry';

/**
 * React hook returning the current local calendar date key (`YYYY-MM-DD`).
 * Automatically updates when the clock crosses local midnight or when the tab
 * wakes/focuses on a new local day.
 */
export function useLocalDateKey(): string {
  const [dateKey, setDateKey] = useState<string>(() => formatLocalDateKey());

  useEffect(() => {
    let timerId: number | null = null;

    const syncAndSchedule = () => {
      const now = new Date();
      const current = formatLocalDateKey(now);
      setDateKey((prev) => (prev === current ? prev : current));
      if (timerId !== null) window.clearTimeout(timerId);
      timerId = window.setTimeout(syncAndSchedule, msUntilNextLocalMidnight(now));
    };

    syncAndSchedule();

    const handleWake = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      syncAndSchedule();
    };
    const unsubscribe = registerEventEntries([
      { target: 'window', type: 'focus', listener: handleWake },
      { target: 'window', type: 'pageshow', listener: handleWake },
      { target: 'document', type: 'visibilitychange', listener: handleWake },
    ]);

    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      unsubscribe();
    };
  }, []);

  return dateKey;
}

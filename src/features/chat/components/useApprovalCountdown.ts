import { useEffect, useMemo, useState } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';

/** A hidden or throttled tab must not extend a host-owned approval deadline. */
export function useApprovalCountdown(toolCallId: string, seconds: number, expiresAt?: number) {
  // Consecutive calls can have the same timeout but own distinct clocks.
  const approval = useMemo(
    () => ({ toolCallId, deadline: expiresAt ?? Date.now() + seconds * 1000 }),
    [toolCallId, expiresAt, seconds],
  );
  const [now, setNow] = useState(Date.now);
  const remaining = Math.max(0, Math.min(seconds, Math.ceil((approval.deadline - now) / 1000)));

  useEffect(() => {
    if (seconds <= 0) return;
    const { deadline } = approval;
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      const time = Date.now();
      setNow(time);
      if (time < deadline) timer = window.setTimeout(tick, Math.min(1000, deadline - time));
    };
    tick();
    const dispose = registerEventEntries([{ target: 'document', type: 'visibilitychange', listener: tick }]);
    return () => {
      window.clearTimeout(timer);
      dispose();
    };
  }, [approval, seconds]);

  return remaining;
}

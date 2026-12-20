import { useCallback, useLayoutEffect, useRef } from 'react';

/** Discard late lookup results when the originating view or import is gone. */
export function useLatestCardLookup(scope?: unknown) {
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current += 1; }, [scope]);

  return useCallback(() => {
    const request = ++generation.current;
    return () => generation.current === request;
  }, []);
}

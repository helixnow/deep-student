import { waitFor } from '@testing-library/react';
import { expect, type Mock } from 'vitest';

// onReady can run before React commits isReady. The menu effect labels the
// grip on the first frame after installing its menu request and keydown listeners.
export function waitForBlockMenuHost<T extends { handle: HTMLElement }>(
  instances: readonly T[],
  ready: Mock,
  readyCalls: number,
) {
  return waitFor(() => {
    expect(ready).toHaveBeenCalledTimes(readyCalls);
    const instance = instances.at(-1)!;
    expect(instance.handle).toBeInTheDocument();
    expect(instance.handle.children[1]).toHaveAttribute('aria-haspopup', 'menu');
    return instance;
  });
}

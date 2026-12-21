import { useState, useSyncExternalStore } from 'react';

type Phase = 'idle' | 'sending' | 'sent';

// IDs can be reused with different arguments. Keep the actual payload out of
// React's key strings, including large or display-redacted command previews.
const payloadIds = new WeakMap<object, number>();
let nextPayloadId = 0;

export function approvalViewKey(...parts: Array<string | number | object | undefined>) {
  return JSON.stringify(parts.map(part => {
    if (!part || typeof part !== 'object') return part;
    let id = payloadIds.get(part);
    if (id === undefined) {
      id = ++nextPayloadId;
      payloadIds.set(part, id);
    }
    return id;
  }));
}

function createSubmission() {
  let phase: Phase = 'idle';
  const listeners = new Set<() => void>();
  function setPhase(next: Phase) {
    phase = next;
    listeners.forEach(listener => listener());
  }
  return {
    snapshot: () => phase,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start() {
      // Also guard re-entry before React has disabled the buttons.
      if (phase !== 'idle') return false;
      setPhase('sending');
      return true;
    },
    finish(delivered: boolean) {
      setPhase(delivered ? 'sent' : 'idle');
    },
    isVisible: () => listeners.size > 0,
  };
}

// The stores retain the pending request object while switching views. A fresh
// object can reuse a call ID after a stream ends, so never lock by ID alone.
const submissions = new WeakMap<object, Map<string, ReturnType<typeof createSubmission>>>();

/** Mount this hook in a component keyed to the owner and request. */
export function useApprovalSubmission(request: object, owner: string) {
  const [submission] = useState(() => {
    let owners = submissions.get(request);
    if (!owners) {
      owners = new Map();
      submissions.set(request, owners);
    }
    const existing = owners.get(owner);
    if (existing) return existing;
    const next = createSubmission();
    owners.set(owner, next);
    return next;
  });
  const phase = useSyncExternalStore(submission.subscribe, submission.snapshot, submission.snapshot);
  return { phase, submission };
}

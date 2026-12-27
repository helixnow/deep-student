import { useEffect, useReducer, useState } from 'react';
import { registerEventEntries } from '../../../src/hooks/useEventRegistry.ts';
import { listenAndroidShares, type IncomingShare } from './android-native.ts';

type Entry = IncomingShare & { phase?: 'active' | 'later' };
type Queue = {
  items: Entry[];
  // Only the pending native snapshot can still contain a completed share.
  acknowledged?: ReadonlySet<string>;
};
type Action =
  | { type: 'recover' | 'settled' | 'resume' }
  | { type: 'receive'; share: IncomingShare }
  | { type: 'claim' | 'later' | 'done'; id: string };

function queueShares(queue: Queue, action: Action): Queue {
  const { items, acknowledged } = queue;
  switch (action.type) {
    case 'recover':
      return { items, acknowledged: new Set() };
    case 'settled':
      return { items };
    case 'receive': {
      const incoming = action.share;
      if (acknowledged?.has(incoming.id)) return queue;
      const previous = items.find(item => item.id === incoming.id);
      if (previous) {
        // A readable delivery supersedes a failed copy, never the reverse.
        if (!previous.error || incoming.error || !(incoming.files?.length || incoming.text)) return queue;
        return { ...queue, items: items.map(item =>
          item.id === incoming.id ? { ...incoming, phase: item.phase } : item) };
      }
      // Startup delivery is unordered. Surface live events immediately and
      // retain the current sheet once used, even if recovery never settles.
      const rank = (item: Entry) => item.phase === 'later' ? 2
        : item.phase === 'active' || (!acknowledged && item.id === items[0]?.id) ? 0 : 1;
      const ordered = [...items, incoming].sort((a, b) => rank(a) - rank(b) || a.receivedAt - b.receivedAt);
      return { ...queue, items: ordered };
    }
    case 'claim':
    case 'later': {
      // A native delivery can be queued before the tap on the still-visible
      // sheet commits. Move the actual target, even if its index changed.
      const entry = items.find(item => item.id === action.id);
      if (!entry) return queue;
      const rest = items.filter(item => item.id !== action.id);
      return { ...queue, items: action.type === 'claim'
        ? [{ ...entry, phase: 'active' }, ...rest]
        : [...rest, { ...entry, phase: 'later' }] };
    }
    case 'done':
      return {
        items: items.filter(item => item.id !== action.id),
        acknowledged: acknowledged && new Set(acknowledged).add(action.id),
      };
    case 'resume':
      return { ...queue, items: items.map(item => item.phase === 'later' ? { ...item, phase: undefined } : item) };
  }
}

export function useIncomingShareQueue() {
  const [queue, dispatch] = useReducer(queueShares, { items: [] });
  const [listener, setListener] = useState<'listen' | 'later' | { error: unknown }>('listen');
  useEffect(() => registerEventEntries([{
    target: 'document', type: 'visibilitychange',
    listener: () => {
      if (document.hidden) return;
      dispatch({ type: 'resume' });
      setListener('listen');
    },
  }]), []);

  useEffect(() => {
    if (listener !== 'listen') return;
    let active = true;
    dispatch({ type: 'recover' });
    type Handle = Awaited<ReturnType<typeof listenAndroidShares>>;
    let subscription: Handle | undefined;
    const remove = async (handle: Handle) => {
      try { await handle.remove(); }
      catch (error) { console.warn('[incomingShare] Could not unregister listener', error); }
    };
    async function connect() {
      try {
        const handle = await listenAndroidShares(share => {
          if (active) dispatch({ type: 'receive', share });
        });
        if (!active) return remove(handle);
        subscription = handle;
      } catch (error) {
        if (!active) return;
        active = false;
        setListener({ error });
      }
      dispatch({ type: 'settled' });
    }
    void connect();
    return () => {
      active = false;
      if (subscription) void remove(subscription);
    };
  }, [listener]);

  const first = queue.items[0];
  const sheet = first && first.phase !== 'later' ? {
    share: first,
    onClaim: () => dispatch({ type: 'claim', id: first.id }),
    onRetry: (share: IncomingShare) => dispatch({ type: 'receive', share }),
    onLater: () => dispatch({ type: 'later', id: first.id }),
    onDone: () => dispatch({ type: 'done', id: first.id }),
  } : null;
  const failure = typeof listener === 'object' ? {
    error: listener.error,
    onRetry: () => setListener('listen'),
    onDismiss: () => setListener('later'),
  } : null;
  return { sheet, failure };
}

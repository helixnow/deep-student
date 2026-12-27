import { useCallback, useRef, useSyncExternalStore } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { DSTU_FOLDER_CHANGE_EVENT } from '@/dstu/folderEvents';
import { toTypedEventListener } from '@/events/registry';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { SYNC_PROGRESS_EVENT } from '@/types/dataGovernance';

type SyncUpdate = { phase?: string; outcome?: string };
type SearchSources = { sessions?: boolean; files?: boolean; flashcards?: boolean };
const INITIAL_REVISION = { sessions: 0, files: 0, flashcards: 0 };

// Vector cleanup can finish after the first reread. Refresh at the SQL purge
// and the final outcome as well, but never for per-chunk progress.
const INDEX_CHANGES = new Set([
  'started', 'index_cleared', 'completed', 'failed', 'resource_completed', 'resource_failed', 'batch_completed',
  'agent_rebuild_started', 'agent_rebuild_completed', 'agent_rebuild_failed',
]);

/**
 * Host events change the identity of the affected queries. Subscribe
 * synchronously so an Enter queued behind a deletion cannot use the old DOM.
 * Manual retry is separate and keeps successful sections.
 */
export function useSearchInvalidation(
  { sessions = false, files = false, flashcards = false }: SearchSources,
  subscribeShown?: (onShown: () => void) => Promise<UnlistenFn>,
) {
  const revision = useRef(INITIAL_REVISION);
  const subscribe = useCallback((notify: () => void) => {
    if (!sessions && !files && !flashcards) return () => {};
    let disposed = false;
    const invalidate = (changes: SearchSources) => {
      if (disposed) return;
      const current = revision.current;
      revision.current = {
        sessions: current.sessions + (changes.sessions ? 1 : 0),
        files: current.files + (changes.files ? 1 : 0),
        flashcards: current.flashcards + (changes.flashcards ? 1 : 0),
      };
      notify();
    };
    const refreshAll = () => invalidate({ sessions, files, flashcards });
    const refreshSessions = () => invalidate({ sessions: true });
    const refreshFiles = () => invalidate({ files: true });
    const onSync = (update: SyncUpdate) => {
      if (update?.phase === 'completed' || update?.outcome === 'partial') refreshAll();
    };
    const stopLocal = registerEventEntries([
      { target: 'window', type: 'data-governance:local-change', listener: refreshAll },
      { target: 'window', type: 'ds-webui-reconnected', listener: refreshAll },
      { target: 'window', type: SYNC_PROGRESS_EVENT, listener: toTypedEventListener(onSync) },
      { target: 'window', type: 'focus', listener: refreshAll },
      { target: 'document', type: 'visibilitychange', listener: () => {
        if (document.visibilityState === 'visible') refreshAll();
      } },
    ]);
    const subscriptions = [
      listen<SyncUpdate>(SYNC_PROGRESS_EVENT, event => onSync(event.payload)),
    ];
    const stops = [stopLocal];
    if (sessions) {
      stops.push(registerEventEntries([
        { target: 'window', type: 'chat-v2:sessions-updated', listener: refreshSessions },
        { target: 'window', type: 'chat-v2:groups-updated', listener: refreshSessions },
      ]));
      subscriptions.push(listen('chat-v2:groups-updated', refreshSessions));
      subscriptions.push(listen('chat-v2:sessions-updated', refreshSessions));
    }
    if (files) {
      stops.push(registerEventEntries([
        { target: 'window', type: DSTU_FOLDER_CHANGE_EVENT, listener: refreshFiles },
      ]));
      subscriptions.push(
        listen('dstu:change', refreshFiles),
        listen<{ type: string }>('vfs-index-progress', event => {
          if (INDEX_CHANGES.has(event.payload?.type)) refreshFiles();
        }),
      );
      if (subscribeShown) subscriptions.push(listen(DSTU_FOLDER_CHANGE_EVENT, refreshFiles));
    }
    if (flashcards) subscriptions.push(listen('fsrs://changed', () => invalidate({ flashcards: true })));
    if (subscribeShown) subscriptions.push(subscribeShown(refreshAll));

    const nativeStops = subscriptions.map(subscription => subscription.catch(() => undefined));
    return () => {
      disposed = true;
      stops.forEach(stop => stop());
      nativeStops.forEach(stop => { void stop.then(unlisten => unlisten?.()); });
    };
  }, [sessions, files, flashcards, subscribeShown]);

  return useSyncExternalStore(subscribe, () => revision.current, () => INITIAL_REVISION);
}

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { sessionManager } from '../../core/session/sessionManager';

interface LocalUpload {
  observe: (attachment?: { previewUrl?: string }) => void;
  cancel: () => void;
}

// A directory import keeps running in its owning store across composer remounts.
// Keep its native path out of persisted drafts and unrelated sessions.
const importsByStore = new WeakMap<object, Map<string, string>>();

function pendingDirectories(store?: object | null) {
  const active = store && importsByStore.get(store);
  if (active) return active;
  const paths = new Map<string, string>();
  if (store) importsByStore.set(store, paths);
  return paths;
}

export function useAttachmentUploadScope(
  sessionId: string | undefined,
  attachments: ReadonlyArray<{ id: string; previewUrl?: string }>,
) {
  const ownerStore = sessionId ? sessionManager.peek(sessionId) : undefined;
  const scope = useMemo(() => ({
    sessionId,
    store: ownerStore,
    disposed: false,
    localUploads: new Map<string, LocalUpload>(),
    directoryPaths: pendingDirectories(ownerStore),
  }), [sessionId, ownerStore]);
  const currentScopeRef = useRef(scope);
  currentScopeRef.current = scope;

  useEffect(() => {
    scope.disposed = false;
    return () => {
      scope.disposed = true;
      for (const upload of scope.localUploads.values()) upload.cancel();
    };
  }, [scope]);

  useEffect(() => {
    for (const [id, task] of scope.localUploads) {
      task.observe(attachments.find((attachment) => attachment.id === id));
    }
  }, [attachments, scope]);

  const isCurrent = useCallback(() => currentScopeRef.current === scope && !scope.disposed, [scope]);
  // A drop may still be reading the file size, or a paste converting HEIC,
  // when the composer switches. Only the original, still-live store may accept it.
  const isOwnerAlive = useCallback(() => scope.store
    ? sessionManager.peek(scope.sessionId!) === scope.store
    : isCurrent(), [isCurrent, scope]);

  const beginUpload = useCallback((id: string, file: File | null, customPreviewUrl?: string) => {
    const { sessionId: ownerSessionId, store } = scope;
    const getAttachment = () => store?.getState().attachments.find((attachment) => attachment.id === id);
    const reader = new FileReader();
    const controller = new AbortController();
    let ownedPreviewUrl = file && !customPreviewUrl ? URL.createObjectURL(file) : undefined;
    const previewUrl = customPreviewUrl ?? ownedPreviewUrl;
    let finished = false;
    let abandoned = false;
    let onFinish: ((abandoned: boolean) => void) | undefined;
    let unsubscribeStore: (() => void) | undefined;
    let unsubscribeSession: (() => void) | undefined;

    const syncPreviewOwner = (attachment?: { previewUrl?: string }) => {
      if (ownedPreviewUrl && attachment?.previewUrl === ownedPreviewUrl) ownedPreviewUrl = undefined;
    };
    const removeLocalTask = () => {
      if (scope.localUploads.get(id)?.cancel === cancel) scope.localUploads.delete(id);
    };
    const finish = (abandon = false) => {
      if (finished) return;
      finished = true;
      abandoned = abandon;
      scope.directoryPaths.delete(id);
      unsubscribeStore?.();
      unsubscribeSession?.();
      if (store || !ownedPreviewUrl) {
        if (ownedPreviewUrl) URL.revokeObjectURL(ownedPreviewUrl);
        removeLocalTask();
      }
      onFinish?.(abandoned);
    };
    const cancel = (abandon = false) => {
      if (ownedPreviewUrl) {
        URL.revokeObjectURL(ownedPreviewUrl);
        ownedPreviewUrl = undefined;
      }
      finish(abandon);
      removeLocalTask();
      controller.abort();
      if (reader.readyState === FileReader.LOADING) reader.abort();
    };
    const observe = (attachment?: { previewUrl?: string }, handled = false) => {
      if (!attachment) {
        cancel(!handled);
        return;
      }
      syncPreviewOwner(attachment);
      if (finished && !ownedPreviewUrl) removeLocalTask();
    };

    if (store) {
      unsubscribeStore = store.subscribe((current, previous) => {
        if (current.attachments === previous.attachments) return;
        const attachment = getAttachment();
        if (!attachment && onFinish) {
          // During a batch clear, the store already cancelled any linked
          // copy of this source. Only an unlinked upload needs our fallback.
          const sourceId = previous.attachments.find(a => a.id === id)?.sourceId;
          if (sourceId && previous.attachments.some(a => a.sourceId === sourceId && a.uploadStage !== 'creating')) {
            observe(undefined, true);
            return;
          }
        }
        observe(attachment);
      });
      unsubscribeSession = sessionManager.subscribe((event) => {
        if (event.sessionId === ownerSessionId && (event.type === 'session-destroyed' || event.type === 'session-evicted')) {
          cancel();
        }
      });
    } else {
      scope.localUploads.set(id, { observe, cancel });
    }

    return {
      reader,
      previewUrl,
      signal: controller.signal,
      getAttachment,
      // Release the in-flight source even after a late IPC response. Teardown
      // or eviction does not by itself request cancellation of the host job.
      onFinish: (callback: (abandoned: boolean) => void) => {
        if (finished) callback(abandoned);
        else onFinish = callback;
      },
      isActive: () => !finished && isOwnerAlive() && (!store || Boolean(getAttachment())),
      finish,
      cancel,
    };
  }, [isOwnerAlive, scope]);

  return { beginUpload, isCurrent, isOwnerAlive, ownerStore, directoryPaths: scope.directoryPaths };
}

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { sessionManager } from '../../core/session/sessionManager';

interface LocalUpload {
  observe: (attachment?: { previewUrl?: string }) => void;
  cancel: () => void;
}

export function useAttachmentUploadScope(
  sessionId: string | undefined,
  attachments: ReadonlyArray<{ id: string; previewUrl?: string }>,
) {
  const scope = useMemo(() => ({
    sessionId,
    disposed: false,
    localUploads: new Map<string, LocalUpload>(),
  }), [sessionId]);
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

  const beginUpload = useCallback((id: string, file: File | null, customPreviewUrl?: string) => {
    const { sessionId: ownerSessionId } = scope;
    const store = ownerSessionId ? sessionManager.peek(ownerSessionId) : undefined;
    const getAttachment = () => store?.getState().attachments.find((attachment) => attachment.id === id);
    const reader = new FileReader();
    const controller = new AbortController();
    let ownedPreviewUrl = file && !customPreviewUrl ? URL.createObjectURL(file) : undefined;
    const previewUrl = customPreviewUrl ?? ownedPreviewUrl;
    let finished = false;
    let unsubscribeStore: (() => void) | undefined;
    let unsubscribeSession: (() => void) | undefined;

    const syncPreviewOwner = (attachment?: { previewUrl?: string }) => {
      if (ownedPreviewUrl && attachment?.previewUrl === ownedPreviewUrl) ownedPreviewUrl = undefined;
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      unsubscribeStore?.();
      unsubscribeSession?.();
      if (store || !ownedPreviewUrl) {
        if (ownedPreviewUrl) URL.revokeObjectURL(ownedPreviewUrl);
        scope.localUploads.delete(id);
      }
    };
    const cancel = () => {
      if (ownedPreviewUrl) {
        URL.revokeObjectURL(ownedPreviewUrl);
        ownedPreviewUrl = undefined;
      }
      finish();
      scope.localUploads.delete(id);
      controller.abort();
      if (reader.readyState === FileReader.LOADING) reader.abort();
    };
    const observe = (attachment?: { previewUrl?: string }) => {
      if (!attachment) {
        cancel();
        return;
      }
      syncPreviewOwner(attachment);
      if (finished && !ownedPreviewUrl) scope.localUploads.delete(id);
    };

    if (store) {
      unsubscribeStore = store.subscribe((current, previous) => {
        if (current.attachments !== previous.attachments) observe(getAttachment());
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
      isActive: () => !finished && (store
        ? sessionManager.peek(ownerSessionId!) === store && Boolean(getAttachment())
        : isCurrent()),
      finish,
      cancel,
    };
  }, [isCurrent, scope]);

  return { beginUpload, isCurrent };
}

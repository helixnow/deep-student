import { useCallback, useEffect, useMemo, useRef } from 'react';
import { sessionManager } from '../../core/session/sessionManager';

interface UploadTask {
  reader: FileReader;
  /** 分块暂存上传的取消信号（大文件路径） */
  controller: AbortController;
  previewUrl: string | undefined;
  ownedPreviewUrl: string | undefined;
  finished: boolean;
}

export function useAttachmentUploadScope(
  sessionId: string | undefined,
  attachments: ReadonlyArray<{ id: string; previewUrl?: string }>,
) {
  const scope = useMemo(() => ({
    sessionId,
    disposed: false,
    tasks: new Map<string, UploadTask>(),
  }), [sessionId]);
  const currentScopeRef = useRef(scope);
  currentScopeRef.current = scope;

  const cancel = useCallback((id: string) => {
    const task = scope.tasks.get(id);
    if (!task) return;
    scope.tasks.delete(id);
    const liveInStore = Boolean(
      task.ownedPreviewUrl &&
      scope.sessionId &&
      sessionManager
        .peek(scope.sessionId)
        ?.getState()
        .attachments.some((att) => att.id === id && att.previewUrl === task.ownedPreviewUrl),
    );
    if (task.ownedPreviewUrl && !liveInStore) {
      URL.revokeObjectURL(task.ownedPreviewUrl);
    }
    task.controller.abort();
    if (task.reader.readyState === FileReader.LOADING) task.reader.abort();
  }, [scope]);

  useEffect(() => {
    scope.disposed = false;
    return () => {
      scope.disposed = true;
      for (const id of Array.from(scope.tasks.keys())) cancel(id);
    };
  }, [scope, cancel]);

  useEffect(() => {
    const byId = new Map(attachments.map((attachment) => [attachment.id, attachment]));
    for (const [id, task] of Array.from(scope.tasks.entries())) {
      const live = byId.get(id);
      if (!live) {
        cancel(id);
        continue;
      }
      if (task.ownedPreviewUrl && live.previewUrl === task.ownedPreviewUrl) {
        task.ownedPreviewUrl = undefined;
      }
      if (task.finished && !task.ownedPreviewUrl) {
        scope.tasks.delete(id);
      }
    }
  }, [attachments, scope, cancel]);

  const isCurrent = useCallback(() => currentScopeRef.current === scope && !scope.disposed, [scope]);

  const beginUpload = useCallback((id: string, file: File | null, customPreviewUrl?: string) => {
    cancel(id);
    const ownedPreviewUrl = file ? URL.createObjectURL(file) : undefined;
    const task: UploadTask = {
      reader: new FileReader(),
      controller: new AbortController(),
      previewUrl: customPreviewUrl ?? ownedPreviewUrl,
      ownedPreviewUrl,
      finished: false,
    };
    scope.tasks.set(id, task);
    if (!isCurrent()) cancel(id);
    return {
      reader: task.reader,
      previewUrl: task.previewUrl,
      signal: task.controller.signal,
      isActive: () => currentScopeRef.current === scope && !scope.disposed &&
        !task.finished && scope.tasks.get(id) === task,
      finish: () => {
        task.finished = true;
        if (!task.ownedPreviewUrl) {
          scope.tasks.delete(id);
        }
      },
      cancel: () => {
        if (scope.tasks.get(id) === task) cancel(id);
      },
    };
  }, [cancel, scope, isCurrent]);

  return { beginUpload, isCurrent };
}

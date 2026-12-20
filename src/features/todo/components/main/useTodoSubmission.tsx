import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { useTodoStore, type TodoInputState, type TodoSubmission } from '../../stores/useTodoStore';
import type { TodoItem } from '../../types';

const EMPTY: TodoInputState = {
  title: '', priority: 'none', dueDate: '', suppressDefaultDue: false,
  failed: [], isSubmitting: false,
};

/** Keep failed entries separate from the editable next draft, including the original list/parent. */
export function useTodoSubmission(scope: string, feedback?: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  onSaved: (item: TodoItem) => void;
}) {
  const { t } = useTranslation(['todo', 'common']);
  const createItem = useTodoStore((s) => s.createItem);
  const updateItem = useTodoStore((s) => s.updateItem);
  const draft = useTodoStore((s) => s.inputDrafts[scope] ?? EMPTY);
  const { failed, isSubmitting } = draft;
  const read = () => useTodoStore.getState().inputDrafts[scope] ?? EMPTY;
  const patch = useCallback((change: Partial<TodoInputState>) => {
    useTodoStore.setState(({ inputDrafts }) => {
      const current = { ...(inputDrafts[scope] ?? EMPTY), ...change };
      const next = { ...inputDrafts };
      if (!current.title && !current.dueDate && current.priority === 'none' &&
          !current.suppressDefaultDue && !current.failed.length && !current.isSubmitting) {
        delete next[scope];
      } else {
        next[scope] = current;
      }
      return { inputDrafts: next };
    });
  }, [scope]);
  const dismiss = (entry: TodoSubmission) => {
    patch({ failed: read().failed.filter((item) => item !== entry) });
  };

  async function submit(entry: TodoSubmission, restoreIfEmpty?: (current: TodoInputState) => boolean) {
    if (read().isSubmitting) return false;
    patch({ isSubmitting: true });
    let created: TodoItem;
    try {
      created = await createItem(entry.input);
      if (entry.estimatedPomodoros) {
        void updateItem({ id: created.id, estimatedPomodoros: entry.estimatedPomodoros });
      }
      if (read().failed.includes(entry)) dismiss(entry);
    } catch {
      const current = read();
      if (!restoreIfEmpty?.(current) && !current.failed.includes(entry)) {
        patch({ failed: [...current.failed, entry] });
      }
      return false;
    } finally {
      patch({ isSubmitting: false });
    }
    // Report both initial and retried saves. A UI callback cannot turn a stored item into a failed draft.
    feedback?.onSaved(created);
    return true;
  }

  // A retry button is disabled during the write and unmounted on success.
  // Hand focus back at activation, never after a late response.
  function resolveFailure(entry: TodoSubmission, action: 'retry' | 'dismiss') {
    feedback?.inputRef.current?.focus({ preventScroll: true });
    if (action === 'retry') void submit(entry);
    else dismiss(entry);
  }

  const failures = failed.map((entry, index) => (
    <div key={index} role="status" className="flex items-center gap-2 px-2 text-xs">
      <span className="min-w-0 flex-1 break-words text-destructive">
        {t('todo:quickAdd.failed', { title: entry.input.title })}
      </span>
      <DsButton variant="ghost" size="sm" disabled={isSubmitting}
        onMouseDown={(event) => { if (feedback) event.preventDefault(); }}
        onClick={() => resolveFailure(entry, 'retry')}>
        {t('common:retry')}
      </DsButton>
      <DsButton variant="ghost" size="sm" disabled={isSubmitting}
        onMouseDown={(event) => { if (feedback) event.preventDefault(); }}
        onClick={() => resolveFailure(entry, 'dismiss')}>
        {t('todo:quickAdd.dismiss')}
      </DsButton>
    </div>
  ));
  return { draft, patch, submit, isSubmitting, failures };
}

import { registerDomainListener } from '@/features/workbench/agent/domainEvents';

type RefreshMemoryView = () => void | Promise<void>;

/** Privacy changes affect the preview, not the list or an in-progress search. */
export function registerMemoryDomainRefresh(
  refreshList: RefreshMemoryView,
  refreshTree: RefreshMemoryView,
  refreshConfig?: RefreshMemoryView,
): () => void {
  return registerDomainListener('memory://changed', ({ action }) => {
    if (action === 'privacy_mode') {
      void refreshConfig?.();
      return;
    }
    void refreshList();
    void refreshTree();
  });
}

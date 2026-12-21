import { useCallback, useEffect, useRef, useState } from 'react';
import { getErrorMessage } from '@/utils/errorUtils';
import { workshopActions, type WorkshopAction, type WorkshopActionResult, type WorkshopAdapter, type WorkshopItem } from './types';

/** Host remains authoritative; a failed RPC must not optimistically claim rollback or cancellation. */
export function useWorkshop(adapter: WorkshopAdapter) {
  const [items, setItems] = useState<WorkshopItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string>();
  const [actionError, setActionError] = useState<{ proposalId: string; raw: string }>();
  const [busyId, setBusyId] = useState<string>();
  const [exported, setExported] = useState<{ proposalId: string; path?: string; name?: string }>();
  const busy = useRef(false);
  const refreshSequence = useRef(0);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    try {
      const next = await adapter.list();
      if (mounted.current && sequence === refreshSequence.current) {
        setItems(next);
        setReadError(undefined);
      }
    } catch (cause) {
      if (mounted.current && sequence === refreshSequence.current) setReadError(getErrorMessage(cause));
    } finally {
      if (mounted.current && sequence === refreshSequence.current) setLoading(false);
    }
  }, [adapter]);
  // A background poll can recover a failed read, but cannot acknowledge a failed user action.
  const retry = useCallback(() => {
    setActionError(undefined);
    return refresh();
  }, [refresh]);
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = adapter.subscribe(() => { void refresh(); });
    void refresh();
    return () => { mounted.current = false; unsubscribe(); };
  }, [adapter, refresh]);

  const act = useCallback(async (action: WorkshopAction, item: WorkshopItem, input?: Record<string, string>): Promise<WorkshopActionResult | false> => {
    // 「在这个对话里修改」 is about the conversation, not a step of the work: the Host checks the state itself.
    // 已有已安装版本时（即使后续迭代 failed），仍允许触发「试用」。
    const canTryInstalled = action === 'try' && item.installed?.phase === 'installed';
    if (!mounted.current || busy.current || (action !== 'bind' && !canTryInstalled && !workshopActions(item.phase).includes(action))) return false;
    busy.current = true;
    setBusyId(item.id);
    setActionError(undefined);
    setExported(undefined);
    if (action !== 'export') ++refreshSequence.current;
    try {
      const result = await (input ? adapter.act(action, item, input) : adapter.act(action, item));
      if (!mounted.current) return false;
      if (action === 'export') {
        setExported({ proposalId: item.proposalId, path: result.exportPath, name: result.exportName });
      } else {
        ++refreshSequence.current;
        const next = result.item;
        setItems(current => result.removed ? current.filter(entry => entry.proposalId !== item.proposalId)
          : next ? current.map(entry => {
            if (entry.proposalId !== item.proposalId) return entry;
            // A poll during the action may already have observed the next step of the same work.
            return entry.revision !== undefined && next.revision !== undefined && entry.revision > next.revision ? entry : next;
          }) : current);
      }
      return result;
    } catch (cause) {
      // Unknown result: refresh before allowing another user action.
      if (mounted.current) await refresh();
      if (mounted.current) setActionError({ proposalId: item.proposalId, raw: getErrorMessage(cause) });
      return false;
    } finally {
      busy.current = false;
      if (mounted.current) setBusyId(undefined);
    }
  }, [adapter, refresh]);
  return { items, loading, readError, actionError, error: readError ?? actionError?.raw, busyId,
    exported, exportPath: exported?.path, exportName: exported?.name, refresh, retry, act };
}

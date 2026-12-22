import { useCallback, useEffect, useRef } from 'react';
import { BREAKPOINTS } from '@/config/breakpoints';

// At most one active host can cross a viewport boundary. Only an ID and its
// save barrier are transferred. Never persist answers or a resume preference.
export type SavedPractice = { id: string; ready: Promise<boolean> };
let transfer: (SavedPractice & { scope: string; mobile: boolean; expires: number; token: symbol }) | null = null;
const MAX_HANDOFF_MS = 2500;

export function isMobileHost() {
  return window.innerWidth < BREAKPOINTS.md;
}

export function offerSavedPractice(scope: string, id: string, sourceMobile: boolean, ready: Promise<boolean>) {
  const mobile = isMobileHost();
  if (mobile === sourceMobile) {
    transfer = null;
    return;
  }
  const item = { scope, id, ready, mobile, token: Symbol(), expires: Date.now() + MAX_HANDOFF_MS };
  transfer = item;
  window.setTimeout(() => {
    if (transfer === item) transfer = null;
  }, MAX_HANDOFF_MS);
}

export function takeSavedPractice(scope: string) {
  // Opening any other bank, or bouncing back before mount, cancels the transfer.
  const item = transfer;
  transfer = null;
  if (!item || item.scope !== scope || item.mobile !== isMobileHost() || item.expires <= Date.now()) return null;
  return { id: item.id, ready: item.ready };
}

/** A mobile host can initially mount inactive. Observe this offer only, then
 * consume it once when active. An explicit action always wins over resuming. */
export function usePracticeViewportHandoff(
  scope: string,
  isActive: boolean | undefined,
  blocked: boolean,
  restore: (saved: SavedPractice) => void,
) {
  // undefined = first mount, null = no pending offer. Never retain draft data here.
  const candidate = useRef<symbol | null | undefined>(undefined);
  const mounted = useRef(false);
  const cancel = useCallback(() => {
    if (transfer && transfer.token === candidate.current) transfer = null;
    candidate.current = null;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // React Strict Mode immediately replays mount effects.
      queueMicrotask(() => { if (!mounted.current) cancel(); });
    };
  }, [cancel]);

  useEffect(() => {
    if (candidate.current === undefined) {
      // An unrelated background window cannot claim the active bank's offer.
      if (isActive === false && transfer?.scope !== scope) {
        candidate.current = null;
        return;
      }
      candidate.current = transfer?.token ?? null;
    }
    if (!candidate.current) return;
    if (!transfer || transfer.token !== candidate.current || transfer.scope !== scope || blocked) {
      cancel();
      return;
    }
    if (isActive === false) return;
    candidate.current = null;
    const saved = takeSavedPractice(scope);
    if (saved) restore(saved);
  }, [scope, isActive, blocked, restore, cancel]);

  return cancel;
}

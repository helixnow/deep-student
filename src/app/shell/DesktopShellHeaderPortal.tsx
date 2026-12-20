import { createContext, useContext } from 'react';
import type { CurrentView } from '@/types/navigation';

interface DesktopShellHeaderPortalContextValue {
  target: HTMLElement | null;
  chatHeaderTarget: HTMLElement | null;
  chatPaneTarget?: HTMLElement | null;
  currentView: CurrentView;
}

const DesktopShellHeaderPortalContext = createContext<DesktopShellHeaderPortalContextValue | null>(null);

export const DesktopShellHeaderPortalProvider = DesktopShellHeaderPortalContext.Provider;

export function useDesktopShellHeaderPortal(view: CurrentView): HTMLElement | null {
  const context = useContext(DesktopShellHeaderPortalContext);
  if (!context || context.currentView !== view) {
    return null;
  }
  return context.target;
}

export function useDesktopShellChatHeaderPortal(): HTMLElement | null {
  const context = useContext(DesktopShellHeaderPortalContext);
  if (!context || context.currentView !== 'chat-v2') {
    return null;
  }
  return context.chatHeaderTarget;
}

/** The chat pane and the in-thread search bar occupy separate titlebar slots. */
export function useDesktopShellChatPanePortal(): HTMLElement | null {
  const context = useContext(DesktopShellHeaderPortalContext);
  return context?.currentView === 'chat-v2' ? context.chatPaneTarget ?? null : null;
}

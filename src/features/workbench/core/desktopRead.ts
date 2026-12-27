import { getDockPinned } from '../components/DockPinnedStore';
import { getVirtualAgentManifest } from './agentRuntime';
import type { AgentCapability } from './types';
import { useWindowStore } from './windowStore';
import { matchesLayout } from './workbenchOps';

export function readDesktop() {
  const { spaceId, layoutGeneration, layoutRestoring, windows, tilingRatios, focusStack, desktopSize } = useWindowStore.getState();
  return {
    spaceId, layoutGeneration, layoutRestoring, windows, tilingRatios, focusStack, desktopSize,
    dockPinned: getDockPinned(), target: getVirtualAgentManifest('desktop'),
  };
}

type DesktopRead = Readonly<ReturnType<typeof readDesktop>>;

/** Selection and hydration may be separated by an asynchronous restore. */
export function isDesktopCurrent(read: DesktopRead, allowRename = false): boolean {
  const now = useWindowStore.getState();
  return read.target === getVirtualAgentManifest('desktop') &&
    !read.layoutRestoring && !now.layoutRestoring && read.layoutGeneration === now.layoutGeneration &&
    read.desktopSize === now.desktopSize && read.dockPinned === getDockPinned() &&
    (allowRename || read.windows === now.windows) && matchesLayout(now, read);
}

/** Advance only the part an action can own. Never acquire a new baseline
 * from an asynchronous response or a synchronous subscriber's edit. */
export function desktopAfterAction(before: DesktopRead, capability: AgentCapability): DesktopRead {
  if (!capability.mutates || !capability.reversible) return before;
  if (capability.targetKinds?.includes('desktop-app')) {
    return { ...before, dockPinned: getDockPinned() };
  }
  const published = useWindowStore.getState().publishedLayoutAfter(before);
  return published ? { ...before, ...published } : before;
}

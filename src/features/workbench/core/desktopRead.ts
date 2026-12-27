import { getDockPinned } from '../components/DockPinnedStore';
import { getVirtualAgentManifest } from './agentRuntime';
import type { AgentActionResult, AgentCapability } from './types';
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

/** Capture the first publication before dispatch. A delayed launch must
 * identify the window it actually opened or focused. Reads grant no rights. */
export function captureDesktopAction(before: DesktopRead, capability: AgentCapability) {
  const publication = useWindowStore.getState().captureLayoutPublication(before);
  return (result?: AgentActionResult): DesktopRead => {
    if (!capability.mutates) return before;
    if (capability.reversible && capability.targetKinds?.includes('desktop-app')) {
      return { ...before, dockPinned: getDockPinned() };
    }
    const update = publication();
    if (!update) return before;
    if (!capability.reversible && (
      (capability.name !== 'launchApp' && capability.name !== 'openSearchResult') ||
      !update.launchId || update.launchId !== result?.details?.windowId
    )) return before;
    return { ...before, ...update.next };
  };
}

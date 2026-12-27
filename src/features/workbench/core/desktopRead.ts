import { actionArgs, stableAgentRef } from '../apps/agentManifestUtils';
import { getDockPinned } from '../components/DockPinnedStore';
import { getVirtualAgentManifest } from './agentRuntime';
import type { AgentActionCall, AgentActionResult, AgentCapability } from './types';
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

/** A later launch can already have restored or focused the same window.
 * Match only the precise inverse contracts emitted by those two actions. */
export function hasRestoredWindow(read: DesktopRead, action: AgentActionCall, capability: AgentCapability): boolean {
  if (!capability.idempotent || !capability.reversible || !capability.mutates ||
      capability.targetIdPath !== 'windowId' || !capability.targetKinds?.includes('desktop-window')) return false;
  const { windowId } = actionArgs(action);
  if (typeof windowId !== 'string' || read.windows[windowId]?.minimized !== false ||
      action.targetRef !== stableAgentRef('desktop', 'window', windowId)) return false;
  if (!Array.isArray(action.expect) || action.expect.length !== 1) return false;
  const [condition] = action.expect;
  if (condition?.kind !== 'state_equals') return false;
  if (action.name === 'focusWindow') {
    return condition.path === 'focusedWindowId' && condition.value === windowId && read.focusStack.at(-1) === windowId;
  }
  return action.name === 'restoreWindow' && condition.path === `windowStates.${windowId}.minimized` &&
    condition.value === false;
}

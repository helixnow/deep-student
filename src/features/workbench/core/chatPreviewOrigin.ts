import { useSyncExternalStore } from 'react';
import { useChatPreviewOrigins } from '@/shared/selection/chatPreviewOrigin';
import { getNotesWorkspaceState, subscribeWorkspaceState } from '../apps/notes/workspaceRegistry';
import { getResourceWorkspaceActive, subscribeActiveWorkspaceResource } from '../apps/content/resourceWorkspaceRegistry';
import type { WorkbenchWindow } from './types';

export { useChatPreviewOrigins, type ChatPreviewOrigin } from '@/shared/selection/chatPreviewOrigin';

const noSubscription = () => () => {};

/** A workspace window can switch tabs without a new OS-level launch. */
export function useChatPreviewOrigin(win?: WorkbenchWindow) {
  const origin = useChatPreviewOrigins(s => win && s[win.id]);
  const type = origin && win?.typeId;
  const mutableResource = type === 'exam' || type === 'essay' || type === 'translation';
  const active = useSyncExternalStore(
    type === 'notes' ? subscribeWorkspaceState : mutableResource ? subscribeActiveWorkspaceResource : noSubscription,
    () => type === 'notes' && win
      ? getNotesWorkspaceState().activeByWindow.get(win.id)?.id
      : mutableResource ? getResourceWorkspaceActive(type) : win?.instanceKey,
  );
  return active && origin?.resourceId === active ? origin : undefined;
}

export function clearChatPreviewOrigin(windowId: string): void {
  const current = useChatPreviewOrigins.getState();
  if (!current[windowId]) return;
  const { [windowId]: _previous, ...remaining } = current;
  useChatPreviewOrigins.setState(remaining, true);
}

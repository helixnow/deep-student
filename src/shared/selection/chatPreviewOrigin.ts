import { create } from 'zustand';

/** A return action belongs to one open reader. It must never be restored by a desktop snapshot. */
export interface ChatPreviewOrigin {
  resourceId: string;
  windowId: string;
  sessionId: string;
  messageId?: string;
  returnToChat: () => void;
}

export const useChatPreviewOrigins = create<Record<string, ChatPreviewOrigin>>(() => ({}));

export function clearChatPreviewOrigin(windowId: string): void {
  const current = useChatPreviewOrigins.getState();
  if (!current[windowId]) return;
  const { [windowId]: _previous, ...remaining } = current;
  useChatPreviewOrigins.setState(remaining, true);
}

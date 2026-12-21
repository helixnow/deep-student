import { invoke } from '@tauri-apps/api/core';

// Both the desktop drag target and the mobile menu can move the same session.
// Send writes in user order, including when a preceding destination was rejected.
const pendingMoves = new Map<string, Promise<void>>();

// A second drop on the original folder can undo a write still in flight.
export function hasPendingSidebarMove(sessionId: string): boolean {
  return pendingMoves.has(sessionId);
}

export function moveSidebarSession(sessionId: string, groupId: string | null): Promise<void> {
  const move = () => invoke<void>('chat_v2_move_session_to_group', { sessionId, groupId });
  const previous = pendingMoves.get(sessionId);
  const request = (previous ? previous.then(move, move) : move()).finally(() => {
    if (pendingMoves.get(sessionId) === request) pendingMoves.delete(sessionId);
  });
  pendingMoves.set(sessionId, request);
  return request;
}

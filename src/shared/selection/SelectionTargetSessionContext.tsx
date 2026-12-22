import { createContext, useContext } from 'react';

// Only a reader opened by a conversation has a destination. A standalone
// reader must keep its own draft flow, even while a chat is mounted behind it.
const SelectionTargetSessionContext = createContext<string | undefined>(undefined);
export const SelectionTargetSessionProvider = SelectionTargetSessionContext.Provider;

export function useSelectionTargetSessionId(): string | undefined {
  return useContext(SelectionTargetSessionContext);
}

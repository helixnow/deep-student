import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { McpServer } from '../mcp-tools/types';
import type { McpEnvRow } from './types';

export type NewServerDraft = {
  id: string;
  mode: 'form' | 'json';
  json: string;
  advanced: boolean;
  envRows: McpEnvRow[];
  fields: {
    name: string;
    transportType: McpServer['transportType'];
    url: string;
    command: string;
    args: string;
    namespace: string;
    apiKey: string;
    env: Record<string, string>;
  };
};

// The settings window outlives individual settings tabs. Keep credentials in
// memory only, scoped to that window. The form itself owns live input state.
type Drafts = {
  server?: NewServerDraft;
  policyDirty: boolean;
  updatePolicy: (dirty: boolean) => void;
  updateServer: (draft?: NewServerDraft) => void;
};

const Context = createContext<Drafts | null>(null);
export const useMcpWorkbenchDraft = () => useContext(Context);

export function McpWorkbenchDraftProvider({
  onDirtyChange, children,
}: { onDirtyChange: (dirty: boolean) => void; children: ReactNode }) {
  const drafts = useMemo<Drafts>(() => ({
    policyDirty: false,
    updatePolicy(dirty) {
      this.policyDirty = dirty;
      onDirtyChange(dirty || Boolean(this.server));
    },
    updateServer(server) {
      this.server = server;
      onDirtyChange(Boolean(server) || this.policyDirty);
    },
  }), [onDirtyChange]);
  return <Context.Provider value={drafts}>{children}</Context.Provider>;
}

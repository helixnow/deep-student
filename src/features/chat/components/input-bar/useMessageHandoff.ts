import { useEffect } from 'react';
import i18n from 'i18next';
import type { StoreApi } from 'zustand';
import { APP_EVENTS, addAppEventListener } from '@/events';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { ChatStore } from '../../core/types/store';
import { getMessageSelections } from '../../context/messageSelections';
import type { AgentMentionItem } from './useModelMentionAutocomplete';

interface HandoffComposer {
  store: StoreApi<ChatStore>;
  sessionId: string;
  availableAgents: AgentMentionItem[];
  selectedAgents: AgentMentionItem[];
  selectedModels: readonly unknown[];
  pageRefs: { pages: readonly number[] } | null;
  onSelectAgent: (agent: AgentMentionItem) => void;
}

/** The message menu prepares an editable draft. Only the normal Send action contacts the CLI. */
export function useMessageHandoff({
  store, sessionId, availableAgents, selectedAgents, selectedModels, pageRefs, onSelectAgent,
}: HandoffComposer) {
  useEffect(() => addAppEventListener(APP_EVENTS.CHAT_V2_SET_INPUT, ({ handoff, content }) => {
    if (!handoff || handoff.sessionId !== sessionId) return;
    const state = store.getState();
    if (state.sessionId !== sessionId || !state.messageMap.has(handoff.messageId)) return;
    const busy = state.inputValue.trim() || state.attachments.length || pageRefs?.pages.length ||
      state.pendingContextRefs.some((ref) => !ref.autoLoaded) ||
      selectedModels.length || selectedAgents.length > 1 || state.sessionStatus !== 'idle';
    if (busy || (selectedAgents.length && !selectedAgents[0].isExternalCli)) {
      showGlobalNotification('warning', i18n.t('agentMesh:handoff.busy'));
      return;
    }
    const target = selectedAgents[0] ?? availableAgents.find(
      (agent) => agent.isExternalCli && agent.agentHandle === handoff.agentHandle,
    ) ?? availableAgents.find((agent) => agent.isExternalCli);
    if (!target) {
      showGlobalNotification('warning', i18n.t('agentMesh:handoff.noCli'));
      return;
    }
    const refs = getMessageSelections(state, handoff.messageId);
    if (!selectedAgents.length) onSelectAgent(target);
    refs.forEach((ref) => state.addContextRef(ref));
    state.setInputValue(content);
    showGlobalNotification('info', i18n.t('agentMesh:handoff.ready', {
      agent: target.name, count: refs.length,
    }));
  }), [store, sessionId, availableAgents, selectedAgents, selectedModels, pageRefs, onSelectAgent]);
}

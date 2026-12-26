import { showGlobalNotification } from '@/components/UnifiedNotification';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import type { ChatComposerCommandContext, ChatMessageActionContext } from '@/ui-sdk';
import { useAgentMeshWorkbenchStore } from './workbenchBridge';

async function notifyCommandError(error: unknown): Promise<void> {
  const { getErrorMessage } = await import('@/utils/errorUtils');
  showGlobalNotification('error', getErrorMessage(error));
}

function preferredExternalHandle(): string {
  const { agents } = useAgentMeshWorkbenchStore.getState();
  return agents.find((agent) => agent.driver !== 'builtin' && agent.available)?.handle ?? '@claude';
}

function commandSession(composer: ChatComposerCommandContext) {
  const store = useAgentMeshWorkbenchStore.getState();
  return { store, chatSessionId: composer.sessionId || store.activeSessionId || 'default-session' };
}

export async function runSwarmCommand(composer: ChatComposerCommandContext): Promise<void> {
  const { store, chatSessionId } = commandSession(composer);
  const goal = composer.input.trim();
  try {
    await store.initializeSwarm({ chatSessionId, goal });
  } catch (error) {
    return notifyCommandError(error);
  }
  if (goal) composer.send(`[蜂群协作目标] ${goal}`);
  else composer.setInput('@all ');
}

export async function runHandoffCommand(composer: ChatComposerCommandContext): Promise<void> {
  const mention = /^\s*@([A-Za-z0-9_-]+)\s*(.*)$/s.exec(composer.input);
  if (!mention) {
    composer.setInput(`${preferredExternalHandle()} ${composer.input.trim()}`);
    return;
  }

  const { store, chatSessionId } = commandSession(composer);
  const targetAgentId = mention[1];
  const summary = mention[2].trim() || undefined;
  const fromRosterName = store.workbench.selectedRosterName ??
    store.membersBySession[chatSessionId]?.find((m) =>
      m.rosterName !== targetAgentId && m.rosterName !== 'deepstudent')?.rosterName ??
    'claude';
  try {
    await store.handoffMemberToCli({ chatSessionId, fromRosterName, targetAgentId, summary, nextTask: summary });
  } catch (error) {
    return notifyCommandError(error);
  }
  composer.setInput('');
}

export function prefillExternalCliHandoff({ sessionId, messageId, content }: ChatMessageActionContext): void {
  if (!sessionId) return;
  dispatchAppEvent(APP_EVENTS.CHAT_V2_SET_INPUT, {
    content: (content ?? '').trim(),
    handoff: { sessionId, messageId, agentHandle: preferredExternalHandle().replace(/^@/, '') },
  });
}

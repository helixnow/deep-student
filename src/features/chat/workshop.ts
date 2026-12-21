/** Public chat-owned assembly port. No other feature reaches into chat stores/navigation. */
import { createSessionWithDefaults } from './core/session/createSessionWithDefaults';
import { sessionManager } from './core/session/sessionManager';
import { requestChatSessionNavigation } from './navigation/pendingChatNavigation';
import { setWorkshopEditing } from './workshopEditing';
import { invoke } from '@tauri-apps/api/core';
import { sessionTitleFromText } from '@/shared/chat/sessionTitleFromText';
import { adapterManager, type AdapterEntry } from './adapters/AdapterManager';
import { readComposerDraft, readPastedContents } from '@/shared/chat/composerDraftStorage';
import { globalSessionDraftLru } from './components/input-bar/composerDraftAndPaste';

async function withWorkshopSession(sessionId: string, run: (store: AdapterEntry['store']) => Promise<void>) {
  const store = sessionManager.getOrCreate(sessionId);
  const { entry, lease } = await adapterManager.getOrCreate(sessionId, store);
  try {
    if (!entry.isReady || entry.error) throw new Error(entry.error ?? 'Chat connection is not ready');
    await adapterManager.waitForListenersReady(sessionId);
    // A close and reopen can replace the adapter even if the session id and store are unchanged.
    if (entry.adapter && (!entry.adapter.initialized || entry.store !== store || adapterManager.get(sessionId) !== entry)) {
      throw new Error('WORKSHOP_STATE: the workshop conversation closed');
    }
    await run(store);
  } finally {
    adapterManager.release(sessionId, lease);
  }
}

function sessionInputs(sessionId: string): HTMLTextAreaElement[] {
  if (typeof document === 'undefined') return [];
  return Array.from(document.querySelectorAll<HTMLTextAreaElement>('[data-slot="composer-text-viewport"] textarea'))
    .filter(input => input.closest<HTMLElement>('[data-wb-chat-session]')?.dataset.wbChatSession === sessionId);
}

export const workshopSessions = {
  create(options: { mode: 'chat'; title: string; metadata: Record<string, unknown> }) {
    return createSessionWithDefaults({ ...options, defaultSkillIds: [] });
  },
  async activateSkill(sessionId: string, skillId: string) {
    const store = sessionManager.getOrCreate(sessionId);
    const activated = await store.getState().activateSkill(skillId);
    if (activated) {
      try {
        await store.getState().saveSession();
      } catch {
        // Ignore persistence errors; in-memory store already holds the activated skill.
      }
    }
    return activated;
  },
  /**
   * Starter sentence as an editable draft in that session's composer; nothing is sent.
   * The conversation is named after the starter (same rule as the host's fallback title),
   * so it doesn't sit in the list as a generic 「新对话」/「插件工坊」.
   */
  async prefill(sessionId: string, text: string) {
    // Text (including an IME candidate) may be submitted or cleared while the adapter settles.
    const hadInput = sessionInputs(sessionId).some(input => input.value);
    return withWorkshopSession(sessionId, async store => {
      // Check after restore. The input bar can also have a draft that will only hydrate when it mounts.
      const state = store.getState();
      if (hadInput || state.inputValue || state.attachments?.length || state.pendingContextRefs?.length
        || sessionInputs(sessionId).some(input => input.value)
        || globalSessionDraftLru.getDraft(sessionId) || readComposerDraft(sessionId) || readPastedContents(sessionId).length) return;
      state.setInputValue(text);
      // New workshop sessions are already named. Only supply a fallback for a blank, untitled chat.
      if (state.title || state.messageOrder?.length) return;
      const title = sessionTitleFromText(text);
      if (!title) return;
      try {
        await invoke('chat_v2_update_session_settings', { sessionId, settings: { title } });
        if (store.getState().title !== state.title) return;
        store.setState({ title });
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
      } catch (error) {
        console.warn('[workshop] failed to title the starter conversation:', error);
      }
    });
  },
  /** Submit the user's explicit workshop request through the normal chat adapter. */
  async submit(sessionId: string, text: string) {
    return withWorkshopSession(sessionId, async store => {
      const state = store.getState();
      if (!state.canSend() || !('_sendCallback' in state) || !state._sendCallback) {
        throw new Error('WORKSHOP_STATE: the conversation cannot send this request');
      }
      // The workshop submitted text only. Explicit empty arrays keep the live chat composer independent.
      await state.sendMessage(text, [], []);
    });
  },
  /** Focus that session's composer (after navigation settles). */
  focus(sessionId: string) {
    if (typeof window === 'undefined') return;
    const origin = document.activeElement;
    const delays = [120, 240, 400, 800, 1500];
    const attempt = (index: number) => {
      // Wait for a cold composer, but never pull focus back after the user moved on.
      const active = document.activeElement;
      if (active && active !== origin && active !== document.body) return;
      for (const input of sessionInputs(sessionId)) {
        const shell = input.closest<HTMLElement>('[data-wb-window-id]');
        if (input.disabled || (shell && shell.dataset.focused !== 'true')) continue;
        if (input !== active) {
          const detail = { sessionId, windowId: shell?.dataset.wbWindowId };
          window.dispatchEvent(new CustomEvent('CHAT_V2_FOCUS_INPUT', { detail }));
        }
        return;
      }
      if (index < delays.length) window.setTimeout(() => attempt(index + 1), delays[index]);
    };
    requestAnimationFrame(() => attempt(0));
  },
  /** Whether the conversation still exists (it may have been deleted since the work was made). */
  async exists(sessionId: string) {
    // A failed read must not move a work to a new conversation.
    const session = await invoke<{ id: string } | null>('chat_v2_get_session', { sessionId });
    return session !== null;
  },
  /** 「正在修改：<名> v<版本>」 above that session's composer; null clears it. */
  setEditing(sessionId: string, label: string | null) {
    setWorkshopEditing(sessionId, label);
  },
  navigate(sessionId: string) {
    requestChatSessionNavigation(sessionId);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
    }
  },
};

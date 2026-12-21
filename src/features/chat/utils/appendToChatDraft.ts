import type { ChatStore } from '../core/types/store';

/** Read the receiving composer's draft at the time of the action. */
export function appendToChatDraft(state: Pick<ChatStore, 'inputValue' | 'setInputValue'>, content: string) {
  if (!content || state.inputValue === content) return;
  state.setInputValue(state.inputValue ? `${state.inputValue}\n\n${content}` : content);
}

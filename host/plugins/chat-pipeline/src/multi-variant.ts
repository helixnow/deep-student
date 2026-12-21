/**
 * pipeline/multi_variant.rs — variant retry helpers.
 *
 * A retry without fresh context refs must reuse the original user canonical
 * content (stable blob hashes and ids), not a re-derived payload.
 */
import type {
  CanonicalContentPart, ChatMessage,
} from '../../../../contracts/ipc/generated/L04-chat-session.ts';

/** A user parent identifies the question even with intervening turns.
 * Assistant parents describe branch lineage, so they use the previous user.
 * Never borrow another question when an explicit parent is unavailable. */
export function sourceUserBeforeAssistant(
  messages: readonly ChatMessage[],
  assistantMessageId: string,
): ChatMessage | null {
  const assistantIndex = messages.findIndex(message => message.id === assistantMessageId);
  const assistant = messages[assistantIndex];
  if (!assistant || assistant.role !== 'assistant') return null;
  if (assistant.parentId != null) {
    const parent = messages.find(message => message.id === assistant.parentId && message.sessionId === assistant.sessionId);
    if (!parent) return null;
    if (parent.role === 'user') return parent;
  }
  for (let index = assistantIndex - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.sessionId === assistant.sessionId && message.role === 'user') return message;
  }
  return null;
}

export function sourceUserCanonicalBeforeAssistant(
  messages: readonly ChatMessage[],
  assistantMessageId: string,
): CanonicalContentPart[] | null {
  return sourceUserBeforeAssistant(messages, assistantMessageId)?._meta?.canonicalContent ?? null;
}

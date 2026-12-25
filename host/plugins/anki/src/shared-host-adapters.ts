/**
 * Portable single-source adapters for shared host services (`chatSession`,
 * `settings`, `preferenceMemory`) consumed by `anki` and `chatanki`.
 *
 * Pure JS + type-only imports: safe for both desktop and mobile profiles.
 */
import type { MessageBlock } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { ChatSessionService } from '../../chat/api.ts';
import type {
  AnkiChatBlock,
  AnkiChatBlockStore,
  AnkiPreferenceMemory,
  AnkiPreferenceObservation,
  AnkiSettingsStore,
  ConsolidateOutcome,
  PreferenceStore,
  PreferenceTimestamp,
  SessionObservation,
} from '../api.ts';

/** Minimal `ChatSessionService` block read/write subset adapted to `AnkiChatBlockStore`. */
export type ChatSessionBlockSource =
  Pick<
    ChatSessionService,
    'getMessage' | 'getSessionMessages' | 'getMessageBlocks' | 'getBlock' | 'createBlock' | 'updateBlock'
  >
  & Partial<
    Pick<
      ChatSessionService,
      'createMessage' | 'getMessageBlocksWithConn' | 'appendBlockIdToMessageWithConn'
    >
  >
  & { readonly database?: { getConn(): SqlExecutor } };

/** Published F4 `SettingsStore` (`get`/`save`) or legacy `AnkiSettingsStore` (`getSetting`/`saveSetting`). */
export type SettingsStoreLike = Partial<Pick<SettingsStore, 'get' | 'save'> & AnkiSettingsStore>;

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** `chatanki_executor.rs:14611-14618`: `msg_<rest>` → `sess_<rest>`, else `orphan_sess_<id>`, first 40 code points. */
export function orphanSessionIdForMessage(messageId: string): string {
  const sessionId = messageId.startsWith('msg_')
    ? `sess_${messageId.slice('msg_'.length)}`
    : `orphan_sess_${messageId}`;
  return Array.from(sessionId).slice(0, 40).join('');
}

function toChatBlock(block: MessageBlock, sessionId: string): AnkiChatBlock {
  return {
    id: block.id,
    sessionId,
    type: block.type,
    status: block.status,
    toolOutput: block.toolOutput ?? (typeof block.content === 'string' ? safeJson(block.content) : null),
    error: block.error ?? null,
    messageId: block.messageId,
    toolName: block.toolName ?? null,
    startedAt: block.startedAt ?? null,
    firstChunkAt: block.firstChunkAt ?? null,
    endedAt: block.endedAt ?? null,
  };
}

function toMessageBlock(block: AnkiChatBlock, existing: MessageBlock | null): MessageBlock {
  const messageId = block.messageId ?? existing?.messageId;
  if (messageId === undefined || messageId === '') {
    throw new Error(`chat block ${block.id} is missing messageId`);
  }
  return {
    id: block.id,
    messageId,
    type: block.type !== '' ? block.type : existing?.type ?? 'anki_cards',
    status: block.status ?? existing?.status ?? 'running',
    content: existing?.content ?? null,
    toolName: block.toolName !== undefined ? block.toolName : existing?.toolName ?? null,
    toolInput: existing?.toolInput ?? null,
    toolOutput: block.toolOutput,
    citations: existing?.citations ?? null,
    error: block.error !== undefined ? block.error : existing?.error ?? null,
    startedAt: block.startedAt !== undefined ? block.startedAt : existing?.startedAt ?? null,
    endedAt: block.endedAt !== undefined ? block.endedAt : existing?.endedAt ?? null,
    firstChunkAt: block.firstChunkAt !== undefined ? block.firstChunkAt : existing?.firstChunkAt ?? null,
  };
}

/**
 * Canonical L04 `ChatSessionService` → `AnkiChatBlockStore` adapter.
 *
 * `upsertBlock` mirrors `chatanki_executor.rs:14592-14691` (`upsert_block_allow_orphan`):
 * clears `content`/`toolInput`/`citations` on upsert, creates a placeholder assistant
 * message when missing (best-effort), and appends the block id to its parent message.
 */
export function adaptChatSessionBlocks(
  session: ChatSessionBlockSource,
  onDebug?: (message: string) => void,
): AnkiChatBlockStore {
  return {
    listSessionBlocks: (sessionId) =>
      session.getSessionMessages(sessionId).flatMap((message) =>
        session.getMessageBlocks(message.id).map((block) =>
          toChatBlock(block, message.sessionId ?? sessionId),
        ),
      ),
    getBlock: (blockId) => {
      const block = session.getBlock(blockId);
      if (block === null) return null;
      const message = session.getMessage(block.messageId);
      if (message === null) {
        throw new Error(`chat block ${blockId} has no parent message`);
      }
      return toChatBlock(block, message.sessionId);
    },
    updateBlock: (block) => {
      const existing = session.getBlock(block.id);
      if (existing === null) throw new Error(`chat block not found: ${block.id}`);
      session.updateBlock(toMessageBlock(block, existing));
    },
    upsertBlock: (block) => {
      const existing = session.getBlock(block.id);
      // AnkiChatBlock has no content/toolInput/citations; ON CONFLICT writes NULL like Rust :14651-14664.
      const input: MessageBlock = {
        ...toMessageBlock(block, existing),
        content: null,
        toolInput: null,
        citations: null,
      };
      if (session.getMessage(input.messageId) === null && typeof session.createMessage === 'function') {
        try {
          session.createMessage({
            id: input.messageId,
            sessionId: orphanSessionIdForMessage(input.messageId),
            role: 'assistant',
            blockIds: [],
            timestamp: Date.now(),
          });
        } catch (error) {
          onDebug?.(
            `[anki-chat-blocks] placeholder message insert skipped for ${input.messageId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      if (existing === null) {
        session.createBlock({ ...input, blockIndex: block.blockIndex ?? 0 } as MessageBlock);
      } else {
        session.updateBlock(input);
      }
      if (session.database !== undefined && typeof session.appendBlockIdToMessageWithConn === 'function') {
        try {
          session.appendBlockIdToMessageWithConn(session.database.getConn(), input.messageId, block.id);
        } catch (error) {
          onDebug?.(
            `[anki-chat-blocks] appendBlockId skipped for ${input.messageId}/${block.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    },
  };
}

/** Canonical F4 `SettingsStore` → `AnkiSettingsStore` adapter (`get`/`save` or `getSetting`/`saveSetting`). */
export function adaptSettingsStore(settings: SettingsStoreLike): AnkiSettingsStore {
  return {
    getSetting: (key) => {
      if (typeof settings.getSetting === 'function') return settings.getSetting(key);
      if (typeof settings.get === 'function') return settings.get(key);
      throw new Error('settings store does not expose get/getSetting');
    },
    saveSetting: (key, value) => {
      if (typeof settings.saveSetting === 'function') settings.saveSetting(key, value);
      else if (typeof settings.save === 'function') settings.save(key, value);
      else throw new Error('settings store does not expose save/saveSetting');
    },
  };
}

/** Maps camelCase chatanki preference observations to L16's snake_case `SessionObservation`. */
export function toSessionObservation(observation: AnkiPreferenceObservation): SessionObservation {
  return {
    extra_requirements: observation.extraRequirements,
    edits: observation.edits.map((edit) => ({ ...edit })),
    deletions: observation.deletions.map((deletion) => ({ ...deletion })),
    generated_count: observation.generatedCount,
    template_used: observation.templateUsed,
  };
}

/** Adapts L16's snake_case `consolidateObservation` into the camelCase `AnkiPreferenceMemory` surface. */
export function adaptAnkiPreferenceMemory(
  consolidate: (
    store: PreferenceStore,
    observation: SessionObservation,
    nowMs: PreferenceTimestamp,
  ) => ConsolidateOutcome,
): AnkiPreferenceMemory {
  return {
    emptyStore: () => ({ entries: [] }),
    consolidateObservation: (store, observation, nowMs) =>
      consolidate(store, toSessionObservation(observation), nowMs),
  };
}

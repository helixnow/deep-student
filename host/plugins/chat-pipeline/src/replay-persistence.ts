/** L03 persistence.rs:423–537. L04 owns all replay-column SQL and compatibility. */
import type { Context } from '@deepseek-ai/cordis';
import type { MessageBlock } from '../../chat/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { ReplaySidecarWriter } from '../api.ts';
import { encodeToolBlockReplay } from './deferred-tool-contracts.ts';
import type { PipelineContext } from './pipeline-context.ts';

export type ReadMessageBlocks = (conn: SqlExecutor, messageId: string) => readonly Pick<MessageBlock, 'id' | 'type'>[];

export const MULTIMODAL_REPLAY_PREFIX = '__ds_mm_replay_v1__:';
export const MULTIMODAL_REPLAY_ESCAPE_PREFIX = '__ds_mm_replay_esc_v1__:';

export type ReplayMultimodalSkeletonPart =
  | { type: 'text'; text: string }
  | { type: 'image_slot'; index: number; mediaType: string };

export interface DecodedUserReplayLlmContent {
  content: string | null;
  multimodalParts: ReplayMultimodalSkeletonPart[] | null;
}

/**
 * Encodes the compiled user message for replay sidecar storage.
 * - Text-only turns persist the exact raw string (`execution.liveUserLlmContent()`).
 * - Multimodal turns with `image_url` parts persist a compact JSON skeleton (text
 *   parts + image slot indices, never duplicating base64 image bytes) so reloaded
 *   history reconstructs byte-identical content block arrays for KV-cache stability.
 */
export function encodeUserReplayLlmContent(execution: PipelineContext): string | null {
  if (execution.options.isContinue === true) return null;
  const compiled = execution.compiledCurrentUserMessage;
  if (compiled === null) return null;
  const parts = compiled.multimodal_content;
  if (parts != null && parts.some(part => part.type === 'image_url')) {
    let imageIndex = 0;
    const skeleton: ReplayMultimodalSkeletonPart[] = parts.map(part => (
      part.type === 'text'
        ? { type: 'text', text: part.text }
        : { type: 'image_slot', index: imageIndex++, mediaType: part.mediaType }
    ));
    return `${MULTIMODAL_REPLAY_PREFIX}${JSON.stringify({ content: compiled.content, parts: skeleton })}`;
  }
  const plain = execution.liveUserLlmContent();
  if (plain === null) return null;
  if (plain.startsWith(MULTIMODAL_REPLAY_PREFIX) || plain.startsWith(MULTIMODAL_REPLAY_ESCAPE_PREFIX)) {
    return `${MULTIMODAL_REPLAY_ESCAPE_PREFIX}${plain}`;
  }
  return plain;
}

/** Decodes either a plain-text `llm_content` sidecar or a v1 multimodal replay skeleton. */
export function decodeUserReplayLlmContent(raw: string | null | undefined): DecodedUserReplayLlmContent {
  if (raw == null || raw === '') return { content: null, multimodalParts: null };
  if (raw.startsWith(MULTIMODAL_REPLAY_ESCAPE_PREFIX)) {
    return { content: raw.slice(MULTIMODAL_REPLAY_ESCAPE_PREFIX.length), multimodalParts: null };
  }
  if (!raw.startsWith(MULTIMODAL_REPLAY_PREFIX)) {
    return { content: raw, multimodalParts: null };
  }
  try {
    const parsed = JSON.parse(raw.slice(MULTIMODAL_REPLAY_PREFIX.length)) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { content: raw, multimodalParts: null };
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.content !== 'string' || !Array.isArray(record.parts)) {
      return { content: raw, multimodalParts: null };
    }
    const parts: ReplayMultimodalSkeletonPart[] = [];
    for (const item of record.parts) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        return { content: raw, multimodalParts: null };
      }
      const entry = item as Record<string, unknown>;
      if (entry.type === 'text' && typeof entry.text === 'string') {
        parts.push({ type: 'text', text: entry.text });
      } else if (
        entry.type === 'image_slot'
        && typeof entry.index === 'number'
        && Number.isInteger(entry.index)
        && entry.index >= 0
        && typeof entry.mediaType === 'string'
      ) {
        parts.push({ type: 'image_slot', index: entry.index, mediaType: entry.mediaType });
      } else {
        return { content: raw, multimodalParts: null };
      }
    }
    if (!parts.some(part => part.type === 'image_slot')) {
      return { content: raw, multimodalParts: null };
    }
    return { content: record.content, multimodalParts: parts };
  } catch {
    return { content: raw, multimodalParts: null };
  }
}

export function existingUserContentBlockId(conn: SqlExecutor, readBlocks: ReadMessageBlocks,
  userMessageId: string): string | null {
  try {
    return readBlocks(conn, userMessageId).find(block => block.type === 'content')?.id ?? null;
  } catch { return null; } // Rust get_message_blocks_with_conn(...).ok()? silently skips lookup errors.
}

export function persistUserLlmContentEarly(execution: PipelineContext, getConnection: () => SqlExecutor,
  readBlocks: ReadMessageBlocks,
  writer: ReplaySidecarWriter, logger: Pick<Context['logger'], 'debug'>): void {
  const llmContent = encodeUserReplayLlmContent(execution);
  if (llmContent === null) {
    logger.debug(`[ChatV2::pipeline] persist_user_llm_content_early: no compiled user message yet, skip (session=${execution.sessionId})`);
    return;
  }
  const conn = getConnection();
  const blockId = existingUserContentBlockId(conn, readBlocks, execution.userMessageId);
  if (blockId === null) {
    logger.debug(`[ChatV2::pipeline] persist_user_llm_content_early: user content block not found (message=${execution.userMessageId}), skip — target row missing; later save points may retry if the block exists`);
    return;
  }
  writer.updateBlockReplayWithConn(conn, blockId, { llmContent, toolCallId: null, roundText: null });
  logger.debug(`[ChatV2::pipeline] persist_user_llm_content_early: llm_content persisted before first provider request (message=${execution.userMessageId}, block=${blockId})`);
}

export function persistReplaySidecar(conn: SqlExecutor, execution: PipelineContext,
  userBlockId: string | null, dirtyBlocks: ReadonlySet<string> | null, writer: ReplaySidecarWriter): void {
  const llmContent = encodeUserReplayLlmContent(execution);
  if (userBlockId !== null && llmContent !== null) {
    writer.updateBlockReplayWithConn(conn, userBlockId, { llmContent, toolCallId: null, roundText: null });
  }
  for (const result of execution.toolResults) {
    const blockId = result.blockId;
    if (blockId == null || (dirtyBlocks !== null && !dirtyBlocks.has(blockId))) continue;
    const toolCallId = result.toolCallId;
    if (toolCallId == null || toolCallId === '') continue;
    const wire = execution.wireToolReplayByToolCallId.get(toolCallId) ?? null;
    const toolRoundId = execution.toolRoundIdByToolCallId.get(toolCallId) ?? null;
    const view = execution.budgetedToolBlockIds.has(blockId) ? result.output : undefined;
    writer.updateBlockReplayWithConn(conn, blockId, { llmContent: encodeToolBlockReplay(wire, toolRoundId, view), toolCallId,
      roundText: execution.roundTextByToolCallId.get(toolCallId) ?? null });
  }
}

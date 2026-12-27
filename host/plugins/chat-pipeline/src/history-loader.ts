/** history.rs::load_chat_history. Repository operations stay behind L04 owner ports. */
import type { Context } from '@deepseek-ai/cordis';
import { ChatV2Error, withHistorySnapshot, type ChatMessage } from '../../chat/api.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { decodeBase64Standard, decodeUtf8Strict, rustTrim, utf8ByteLength } from '../../../platform/util/index.ts';
import type { HistoryContext } from './history-vfs-context.ts';
import type { RuntimeRootsService } from '../../agent-workspace/api.ts';
import { createToolOutputReplay } from './tool-output-replay.ts';
import type { PipelineHistoryStore } from './history-port.ts';
import type { PersistenceBlock } from './persistence-port.ts';
import type { PipelineContext } from './pipeline-context.ts';
import {
  advanceMicrocompactAnchor, imagePart, microcompactBatchEligibleTurns, microcompactOldToolOutputs, textPart,
  type LegacyChatMessage, type MicrocompactAnchor, type MultimodalContentPart,
} from './microcompact.ts';
import { makeSummarySystemMessage, unverifiedHistory } from './compaction-prompts.ts';
import { activeVariantArtifactsByUser, buildToolRoundMessages, canonicalContentForHistory,
  filterBlocksForActiveVariant, historyMessage, isToolCallBlock, partitionWorkspaceInjections,
  repairToolChain, validateToolChain } from './history-replay.ts';
import { decodeUserReplayLlmContent, type ReplayMultimodalSkeletonPart } from './replay-persistence.ts';
import { buildSkillToolContractOptions } from './tool-round.ts';
import { sourceUserBeforeAssistant } from './multi-variant.ts';
import { sniffImageMime } from './images.ts';
import { insertTransientSkillMessages, parseSkillInjectionAnchors, rebuildAnchoredSkillMessagesGated } from './skill-injection.ts';
import { toBase64, fromBase64 } from '../../../platform/crypto/encoding.ts';
import { screenshotProjection } from './screenshot-output.ts';
import { filteredSummary, hasProtectedTool, projectToolDelivery, RECHECK_TOOL, type EvidenceAuthority } from './tool-evidence.ts';

export const DEFAULT_MAX_MICROCOMPACT_ANCHORS = 256;

// Compare decoded rows directly. Serializing an entire history duplicates
// large attachments and treats object key order as user-visible input.
function sameInput(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameInput(v, b[i]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key)
    && sameInput((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

// Changes to display metadata (e.g. elapsed time) don't invalidate the
// request. An active variant's selection and artifacts do affect replay.
function historyInput(m: ChatMessage) {
  const meta = m._meta;
  const active = m.variants?.find(v => v.id === m.activeVariantId);
  return [m.id, m.role, m.timestamp, m.persistentStableId, m.parentId, m.supersedes, m.attachments,
    m.activeVariantId, active?.blockIds ?? m.blockIds, active?.meta?.canonicalArtifacts,
    meta?.canonicalContent, meta?.contextSnapshot?.userRefs, meta?.skillInjectionAnchors, meta?.toolResults,
    meta?.openai_responses_web_search_items, meta?.responseReasoningItems];
}

type Upload = NonNullable<ChatMessage['attachments']>[number];

/** The same upload can occur twice in an imported row. Never merge two
 * distinct uploads by name, or pick stale bytes from conflicting copies. */
function readyUploads(message: ChatMessage): Upload[] {
  if (!Array.isArray(message.attachments) || !message.attachments.length) return [];
  const uploads = new Map<string, Upload | null>();
  for (const file of message.attachments) {
    if (!file || typeof file.id !== 'string' || !file.id) continue;
    const previous = uploads.get(file.id);
    if (previous === undefined) uploads.set(file.id, file);
    else if (!sameInput(previous, file)) uploads.set(file.id, null);
  }
  return [...uploads.values()].filter((file): file is Upload => file?.status === 'ready'
    && typeof file.name === 'string' && typeof file.mimeType === 'string'
    && (file.previewUrl == null || typeof file.previewUrl === 'string'));
}

function inlineImages(uploads: Upload[], provided: readonly string[]) {
  const images = [];
  for (const file of uploads) {
    if (file.type !== 'image' || !file.previewUrl?.startsWith('data:image/')) continue;
    const [header, base64] = file.previewUrl.split(',', 2);
    if (!base64 || !header?.endsWith(';base64') || provided.includes(base64)) continue;
    // Legacy migration labelled every image JPEG, even PNGs. Match the
    // compiler's signature check without decoding an entire image here.
    const { bytes } = decodeBase64Standard(base64.slice(0, 16));
    images.push({ base64, mediaType: (bytes && sniffImageMime(bytes)) ?? file.mimeType });
  }
  return images;
}

type Logger = Pick<Context['logger'], 'warn' | 'info' | 'debug'>;
export interface HistoryDependencies {
  evidence?: EvidenceAuthority;
  runtimeRoots?(): Pick<RuntimeRootsService, 'restoreToolOutput'> | undefined;
  getConnection(): DatabaseHandle;
  getVfsConnection(): SqlExecutor | null;
  resolveSnapshots(messages: readonly ChatMessage[], conn: SqlExecutor): Promise<Map<string, HistoryContext>>;
  extractDocument(name: string, base64: string): Promise<string>;
  logger: Logger;
  /** Shared per-session microcompact anchors persisted across turns on PipelineService. */
  microcompactAnchors?: Map<string, MicrocompactAnchor>;
  /** Bounded LRU cap for `microcompactAnchors` (default 256). */
  maxMicrocompactAnchors?: number;
}
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Only remove the generated delta from the stored wrapper; the escaped user query stays verbatim. */
function withoutReplayedMemoryDelta(text: string): string {
  return text.replace(/<memory_delta>\n[\s\S]*?\n<\/memory_delta>/g, '');
}

function reconstructMultimodalParts(
  skeleton: readonly ReplayMultimodalSkeletonPart[] | null,
  images: readonly string[],
  canonicalImageCount: number,
): MultimodalContentPart[] | null {
  if (skeleton === null || skeleton.length === 0) return null;
  const availableSlots = Math.max(images.length, canonicalImageCount);
  if (availableSlots === 0) return null;
  const parts: MultimodalContentPart[] = [];
  for (const part of skeleton) {
    if (part.type === 'text') {
      parts.push(textPart(part.text));
    } else if (part.index < availableSlots) {
      parts.push(imagePart(part.mediaType, images[part.index] ?? ''));
    }
  }
  return parts.some(part => part.type === 'image_url') ? parts : null;
}

function normalizeMicrocompactAnchor(raw: unknown): MicrocompactAnchor | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const turns = typeof obj.eligible_user_turns === 'number'
    ? obj.eligible_user_turns
    : typeof obj.eligibleUserTurns === 'number'
      ? obj.eligibleUserTurns
      : null;
  if (turns === null || !Number.isInteger(turns) || turns < 0) return null;
  const lineage = typeof obj.lineage === 'string' ? obj.lineage : null;
  return { lineage, eligible_user_turns: turns };
}

const persistedMicrocompactAnchorsByMap = new WeakMap<
  Map<string, MicrocompactAnchor>,
  Map<string, MicrocompactAnchor>
>();

export class PipelineHistoryLoader {
  get evidence(): EvidenceAuthority | undefined { return this.deps.evidence; }
  private readonly store: PipelineHistoryStore;
  private readonly deps: HistoryDependencies;
  private readonly microcompactAnchors: Map<string, MicrocompactAnchor>;
  private readonly maxMicrocompactAnchors: number;
  constructor(store: PipelineHistoryStore, deps: HistoryDependencies) {
    this.store = store;
    this.deps = deps;
    this.microcompactAnchors = deps.microcompactAnchors ?? new Map<string, MicrocompactAnchor>();
    this.maxMicrocompactAnchors = Math.max(1, Math.trunc(deps.maxMicrocompactAnchors ?? DEFAULT_MAX_MICROCOMPACT_ANCHORS));
  }

  private persistedAnchors(): Map<string, MicrocompactAnchor> {
    let persistedMap = persistedMicrocompactAnchorsByMap.get(this.microcompactAnchors);
    if (persistedMap === undefined) {
      persistedMap = new Map<string, MicrocompactAnchor>();
      persistedMicrocompactAnchorsByMap.set(this.microcompactAnchors, persistedMap);
    }
    return persistedMap;
  }

  /** Parallel edits choose their models before reserving the reply. Bind the
   * inline uploads to the edited question now, then verify in the reservation
   * transaction before a newly arrived user can become the inferred source. */
  captureEditSource(sessionId: string, userId: string) {
    const read = (conn: SqlExecutor) => {
      const [user] = this.store.getMessagesByIdsWithConn(conn, sessionId, [userId]);
      if (user?.role !== 'user') throw new ChatV2Error('Validation', 'The conversation changed. Reopen it before trying again.');
      const [blocks] = this.store.getHistoryBlocksWithReplayWithConn(conn, [userId]);
      return [historyInput(user), blocks.get(userId)];
    };
    const original = withHistorySnapshot(this.deps.getConnection(), read);
    return (tx: SqlExecutor, replyId: string) => {
      const ids = this.store.getSessionMessageIdsWithConn(tx, sessionId);
      if (ids[ids.indexOf(replyId) - 1] !== userId || !sameInput(original, read(tx))) {
        throw new ChatV2Error('Validation', 'The conversation changed. Reopen it before trying again.');
      }
    };
  }

  private compactionView(conn: SqlExecutor, session: string, ids: string[],
    sourceId: string | null): [LegacyChatMessage | null, string[], string | null] {
    const log = this.deps.logger;
    try {
      const artifacts = new Set(this.store.getCompactionSummaryMessageIdsWithConn(conn, session));
      ids = ids.filter(id => !artifacts.has(id));
    } catch (error) { log.warn(`[compaction] failed to identify summary artifacts for session=${session}: ${errorText(error)}`); }
    let record;
    try { record = this.store.getActiveCompactionWithConn(conn, session); }
    catch (error) {
      log.warn(`[compaction] apply_compaction_view: get_active_compaction failed for session=${session}: ${errorText(error)}; falling back to raw history (may exceed context window)`);
      return [null, ids, null];
    }
    if (record === null) return [null, ids, null];
    let summary = '';
    let metadata: unknown;
    try {
      const [blocks] = this.store.getHistoryBlocksWithReplayWithConn(conn, [record.summaryMessageId]);
      const block = blocks.get(record.summaryMessageId)?.find(b => b.type === 'compaction_summary');
      summary = block?.content ?? '';
      metadata = block?.toolOutput;
    }
    catch (error) { log.warn(`[compaction] apply_compaction_view: read summary blocks failed for session=${session} msg=${record.summaryMessageId}: ${errorText(error)}`); }
    if (rustTrim(summary) === '') {
      log.warn(`[compaction] apply_compaction_view: summary text is empty for session=${session}; falling back to raw history`);
      return [null, ids, null];
    }
    const summaryOnly = record.tailStartMessageId === record.summaryMessageId;
    const boundary = summaryOnly ? record.rangeEndMessageId ?? '' : record.tailStartMessageId;
    const index = ids.indexOf(boundary);
    if (index < 0) {
      log.warn(`[compaction] tail boundary missing for session=${session} compaction=${record.id}; using raw history`);
      return [null, ids, null];
    }
    const start = index + (summaryOnly ? 1 : 0);
    const filtered = filteredSummary(metadata);
    const projection = screenshotProjection(metadata, summary);
    if (projection === 'changed') summary = RECHECK_TOOL;
    else if (!filtered || projection === 'legacy') {
      try {
        const sourceIds = ids.slice(0, start);
        const messages = this.store.getMessagesByIdsWithConn(conn, session, sourceIds);
        const [covered] = this.store.getHistoryBlocksWithReplayWithConn(conn, sourceIds);
        if (!start || messages.length < start || (!filtered && hasProtectedTool(covered.values()))
          || unverifiedHistory(record, messages, covered, projection === 'legacy' ? summary : null)) summary = RECHECK_TOOL;
      } catch { summary = RECHECK_TOOL; }
    }
    // A retry can target an earlier question already included in the summary.
    // The compiler will supply that question once, outside of history.
    const source = sourceId === null ? -1 : ids.indexOf(sourceId);
    if (source >= 0 && source < start) return [null, ids, null];
    return [makeSummarySystemMessage(summary, record.id), ids.slice(start), record.id];
  }

  /** Keep the ID boundary, summary, messages, blocks and sidecars in one read
   * snapshot. Release SQLite before resolving attachments or any other await. */
  private readHistory(sessionId: string, assistantId: string | null, inferSource: boolean, current?: PipelineContext) {
    return withHistorySnapshot(this.deps.getConnection(), conn => {
      const allIds = this.store.getSessionMessageIdsWithConn(conn, sessionId);
      if (!allIds.length) return null;
      const continuing = current?.options.isContinue === true;
      const target = assistantId === null ? -1 : allIds.indexOf(assistantId);
      if (continuing && target < 0) return null;
      const throughReply = target < 0 ? allIds : allIds.slice(0, target + 1);
      // New sends, edits and wake/goal prompts may have no stored assistant.
      // Only infer the question when there is an actual reply to bind it to.
      const bound = target >= 0 && !continuing && inferSource
        ? this.store.getMessagesByIdsWithConn(conn, sessionId, throughReply) : null;
      // Edits reuse a specific user row, but don't infer a source from the
      // reserved reply. A wake has no such row and must keep the previous turn.
      // A replacing retry has a fresh write-side ID and names its source separately.
      const retryId = current?.retrySourceUserId;
      const editId = !inferSource && !continuing && current?.options.skipUserMessageSave
        && target >= 0 && throughReply.includes(current.userMessageId) ? current.userMessageId : undefined;
      const sourceId = retryId ?? editId;
      let source = bound && assistantId !== null ? sourceUserBeforeAssistant(bound, assistantId) : null;
      if (sourceId !== undefined && allIds.includes(sourceId)) {
        source = this.store.getMessagesByIdsWithConn(conn, sessionId, [sourceId]).find(m => m.role === 'user') ?? null;
      }
      const currentId = retryId ?? source?.id ?? current?.userMessageId ?? null;
      const historyIds = continuing ? throughReply : throughReply.filter(id => id !== assistantId);
      const [summary, tail, activeCompactionId] = this.compactionView(conn, sessionId, historyIds, currentId);
      const keep = new Set(tail);
      if (currentId !== null) {
        if (continuing) keep.add(currentId);
        else keep.delete(currentId);
      }
      if (continuing && assistantId !== null) keep.add(assistantId);
      const messages = bound
        ? bound.filter(message => keep.has(message.id))
        : this.store.getMessagesByIdsWithConn(conn, sessionId, historyIds.filter(id => keep.has(id)));
      const [byMessage, replay] = this.store.getHistoryBlocksWithReplayWithConn(conn, messages.map(m => m.id));
      // Reuse the rows just loaded, without keeping a transaction open while
      // compiling, waiting for a tool, or talking to the model. Only the rows
      // used for this request matter. The running answer has its own writer.
      const inputs = messages.filter(m => m.id !== assistantId);
      const required = new Set(inputs.map(m => m.id));
      if (assistantId !== null && target >= 0) required.add(assistantId);
      if (currentId !== null && allIds.includes(currentId)) required.add(currentId);
      const check = !required.size && !summary ? undefined : () => {
        const live = withHistorySnapshot(this.deps.getConnection(), tx => {
          // Moving to an isolated study space can withdraw earlier messages
          // without changing any message or block in the original selection.
          const visible = new Set(this.store.getSessionMessageIdsWithConn(tx, sessionId));
          for (const id of required) if (!visible.has(id)) return false;
          if (summary) {
            const [now, , id] = this.compactionView(tx, sessionId, historyIds, currentId);
            if (id !== activeCompactionId || now?.content !== summary.content) return false;
          }
          for (let start = 0; start < inputs.length; start += 400) {
            const batch = inputs.slice(start, start + 400);
            const ids = batch.map(m => m.id);
            const currentMessages = this.store.getMessagesByIdsWithConn(tx, sessionId, ids);
            if (!sameInput(batch.map(historyInput), currentMessages.map(historyInput))) return false;
            const [blocks, sidecars] = this.store.getHistoryBlocksWithReplayWithConn(tx, ids);
            for (const [index, m] of batch.entries()) {
              const used = filterBlocksForActiveVariant(m, byMessage.get(m.id) ?? []);
              if (!sameInput(used, filterBlocksForActiveVariant(currentMessages[index]!, blocks.get(m.id) ?? []))
                || used.some(b => !sameInput(replay.get(b.id), sidecars.get(b.id)))) return false;
            }
          }
          return true;
        });
        if (!live) throw new ChatV2Error('Validation', 'The conversation changed. Reopen it before trying again.');
      };
      return { summary, activeCompactionId, messages, byMessage, replay, source, check };
    });
  }

  private async applyAnchoredMicrocompact(sessionId: string, activeCompactionId: string | null,
    history: LegacyChatMessage[]): Promise<void> {
    const batchEligible = microcompactBatchEligibleTurns(history);
    const persistedMap = this.persistedAnchors();
    let previous = this.microcompactAnchors.get(sessionId) ?? null;
    let persisted = persistedMap.get(sessionId) ?? null;
    if (previous === null && typeof this.store.getMicrocompactAnchor === 'function') {
      try {
        const hydrated = await this.store.getMicrocompactAnchor(sessionId);
        const normalized = normalizeMicrocompactAnchor(hydrated);
        if (normalized !== null) {
          previous = normalized;
          persisted = normalized;
          persistedMap.delete(sessionId);
          persistedMap.set(sessionId, { ...normalized });
        }
      } catch (error) {
        this.deps.logger.debug(
          `[ChatV2::pipeline] Failed to hydrate microcompact anchor for session=${sessionId}: ${errorText(error)}`,
        );
      }
    }
    const [nextAnchor, effectiveEligible] = advanceMicrocompactAnchor(
      previous,
      activeCompactionId,
      batchEligible,
    );
    this.microcompactAnchors.delete(sessionId);
    this.microcompactAnchors.set(sessionId, nextAnchor);
    while (this.microcompactAnchors.size > this.maxMicrocompactAnchors) {
      const oldestKey = this.microcompactAnchors.keys().next().value;
      if (oldestKey === undefined) break;
      this.microcompactAnchors.delete(oldestKey);
      persistedMap.delete(oldestKey);
    }
    const changed = persisted === null
      || persisted.lineage !== nextAnchor.lineage
      || persisted.eligible_user_turns !== nextAnchor.eligible_user_turns;
    if (changed && typeof this.store.setMicrocompactAnchor === 'function') {
      try {
        await this.store.setMicrocompactAnchor(sessionId, { ...nextAnchor });
        if (this.microcompactAnchors.get(sessionId) === nextAnchor) {
          persistedMap.delete(sessionId);
          persistedMap.set(sessionId, { ...nextAnchor });
        }
      } catch (error) {
        this.deps.logger.debug(
          `[ChatV2::pipeline] Failed to persist microcompact anchor for session=${sessionId}: ${errorText(error)}`,
        );
      }
    }
    if (effectiveEligible > 0) {
      const compacted = microcompactOldToolOutputs(history, effectiveEligible);
      if (compacted > 0) {
        this.deps.logger.debug(
          `[ChatV2::pipeline] Microcompacted ${compacted} old tool output(s) for session=${sessionId} `
          + `(eligible_turns=${effectiveEligible}, lineage=${activeCompactionId ?? 'none'})`,
        );
      }
    }
  }

  private async documents(uploads: Upload[], signal?: AbortSignal | null): Promise<NonNullable<LegacyChatMessage['doc_attachments']> | null> {
    const docs: NonNullable<LegacyChatMessage['doc_attachments']> = [];
    for (const attachment of uploads) {
      if (signal?.aborted) throw new ChatV2Error('Cancelled');
      if (attachment.type !== 'document') continue;
      const doc = { name: attachment.name, mime_type: attachment.mimeType, size_bytes: attachment.size,
        text_content: null as string | null, base64_content: null as string | null };
      const value = attachment.previewUrl?.startsWith('data:') ? attachment.previewUrl.split(',')[1] : undefined;
      if (value !== undefined) {
        const isText = attachment.mimeType.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript'].includes(attachment.mimeType);
        if (isText) {
          try {
            const bytes = fromBase64(value);
            if (toBase64(bytes) === value) doc.text_content = decodeUtf8Strict(bytes);
          } catch { doc.text_content = null; } // Rust STANDARD.decode(...).ok().and_then(String::from_utf8(...).ok()).
        } else {
          doc.base64_content = value;
          // The document service cannot cancel a read. Release the edited
          // turn on Stop and ignore the late result (including failures).
          let abort: (() => void) | undefined;
          try {
            const cancelled = signal && new Promise<never>((_, reject) => {
              abort = () => reject(new ChatV2Error('Cancelled'));
              signal.addEventListener('abort', abort, { once: true });
            });
            const parsed = this.deps.extractDocument(attachment.name, value);
            doc.text_content = await (cancelled ? Promise.race([cancelled, parsed]) : parsed);
            this.deps.logger.debug(`[ChatV2::pipeline] Extracted ${utf8ByteLength(doc.text_content)} chars from history document: ${attachment.name}`);
          } catch (error) {
            if (signal?.aborted) throw new ChatV2Error('Cancelled');
            this.deps.logger.debug(`[ChatV2::pipeline] Could not parse history document ${attachment.name}: ${errorText(error)}`);
          } finally { if (abort) signal?.removeEventListener('abort', abort); }
        }
      }
      docs.push(doc);
    }
    return docs.length ? docs : null;
  }

  /** Finish parsing inline documents before resolving live references. A later
   * turn can yield to a deletion or edit of an earlier turn's VFS source. */
  private async prepareMedia(messages: readonly ChatMessage[], source: ChatMessage | null,
    vfs: SqlExecutor | null, current?: PipelineContext) {
    const files = new Map<string, { uploads: Upload[]; documents: LegacyChatMessage['doc_attachments'] }>();
    for (const message of messages) {
      if (!message.attachments?.length) continue;
      const uploads = readyUploads(message);
      files.set(message.id, { uploads, documents: await this.documents(uploads) });
    }
    const inline = await this.inlineAttachments(source, current);
    const users = messages.filter(message => message.role === 'user' && message._meta?.contextSnapshot?.userRefs?.length);
    const contexts = vfs && users.length ? await this.deps.resolveSnapshots(users, vfs) : null;
    return { files, inline, contexts };
  }

  private historyImages(message: ChatMessage, uploads: Upload[], vfsImages: string[],
    skeleton: ReplayMultimodalSkeletonPart[] | null, canonicalImageCount: number) {
    const inline = inlineImages(uploads, vfsImages);
    // An edited prompt's replay skeleton only indexes the formatted VFS
    // blocks. An independent upload must not occupy a missing VFS slot.
    const hasRefs = !!message._meta?.contextSnapshot?.userRefs?.length;
    const images = hasRefs ? vfsImages : [...inline.map(image => image.base64), ...vfsImages];
    const reconstructedMultimodal = message.role === 'user'
      ? reconstructMultimodalParts(skeleton, images, canonicalImageCount) : null;
    if (hasRefs && inline.length) {
      if (reconstructedMultimodal) {
        for (const image of inline) reconstructedMultimodal.push(imagePart(image.mediaType, image.base64));
      } else {
        while (images.length < canonicalImageCount) images.push('');
        for (const image of inline) images.push(image.base64);
      }
    }
    return { images, reconstructedMultimodal };
  }

  /** Old inline uploads have no send-time VFS ref. Keep just their payloads,
   * never the old question, wrapper, canonical text or context snapshot. */
  private async inlineAttachments(source: ChatMessage | null, current?: PipelineContext) {
    if (!source?.attachments?.length) return null;
    const hasRefs = !!source._meta?.contextSnapshot?.userRefs?.length;
    const uploads = readyUploads(source);
    const provided = current?.userContextRefs.flatMap(ref =>
      ref.formattedBlocks.flatMap(block => block.type === 'image' ? [block.base64] : [])) ?? [];
    const images = inlineImages(uploads, provided).map(image => imagePart(image.mediaType, image.base64));
    const docs = await this.documents(uploads.filter(file => !hasRefs || file.previewUrl?.startsWith('data:')),
      current?.cancellationToken());
    if (!images.length && !docs) return null;
    const message = historyMessage('user', '');
    message.multimodal_content = images.length ? images : null;
    message.doc_attachments = docs;
    return message;
  }

  async loadChatHistory(ctx: PipelineContext): Promise<void> {
    const log = this.deps.logger;
    log.debug(`[ChatV2::pipeline] Loading chat history for session=${ctx.sessionId}`);
    let vfs: SqlExecutor | null = null;
    try { vfs = this.deps.getVfsConnection(); }
    catch (error) { log.warn(`[ChatV2::pipeline] Failed to get vfs.db connection for history context_snapshot: ${errorText(error)}`); }
    // A registered edit or replacement names its own question. A wake reserves
    // an empty reply too, but the preceding user belongs to the previous turn.
    const inferSource = ctx.options.skipUserMessageSave === true &&
      (ctx.options.skipAssistantMessageSave === true || ctx.options.targetVariantId != null || ctx.options.streamGeneration == null);
    const snapshot = this.readHistory(ctx.sessionId, ctx.assistantMessageId, inferSource, ctx);
    ctx.checkHistory = snapshot?.check;
    const restore = createToolOutputReplay(ctx.sessionId, this.deps.runtimeRoots?.(), ctx.cancellationToken?.());
    ctx.continuedUserIndex = -1;
    if (!snapshot) {
      log.debug(`[ChatV2::pipeline] No chat history found for session=${ctx.sessionId}`);
      ctx.chatHistory = []; return;
    }
    const continuing = ctx.options.isContinue === true;
    const { summary, activeCompactionId, messages, byMessage, replay, source } = snapshot;
    const media = await this.prepareMedia(messages, source, vfs, ctx);
    if (!messages.length) {
      log.debug(`[ChatV2::pipeline] No chat history after excluding current messages for session=${ctx.sessionId}`);
      ctx.chatHistory = summary === null ? [] : [summary];
      if (media.inline) ctx.chatHistory.push(media.inline);
      return;
    }
    const activeArtifacts = activeVariantArtifactsByUser(messages);
    const toolContracts = buildSkillToolContractOptions(ctx.options);
    const mismatches: string[] = [];
    const skillContents = ctx.options.replaySkillContents ?? ctx.options.skillContents;
    const skills = skillContents == null ? null : new Map(Object.entries(skillContents));
    log.debug(`[ChatV2::pipeline] Loading all ${messages.length} unsummarized messages`);
    const history: LegacyChatMessage[] = [];
    let continuedUser: LegacyChatMessage | null = null;
    let lastUser: number | null = null;
    for (const message of messages) {
      const resumingMessage = continuing && message.id === ctx.assistantMessageId;
      const resumeVariantId = resumingMessage ? ctx.options.continueVariantId : null;
      const blocks = filterBlocksForActiveVariant(
        resumeVariantId ? { ...message, activeVariantId: resumeVariantId } : message,
        byMessage.get(message.id) ?? [],
      );
      const wsInjections = message.role === 'assistant' ? partitionWorkspaceInjections(blocks) : null;
      if (wsInjections !== null && wsInjections.legacy.length > 0) {
        for (const wsMsg of wsInjections.legacy) {
          history.splice(Math.min(lastUser ?? history.length, history.length), 0, wsMsg);
          if (lastUser !== null) lastUser++;
        }
      }
      const anchorValue = message.role === 'assistant' ? message._meta?.skillInjectionAnchors : null;
      const anchors = anchorValue == null ? null : parseSkillInjectionAnchors(JSON.stringify(anchorValue));
      if (anchors?.turnSkillIds.length) {
        const restored = rebuildAnchoredSkillMessagesGated(anchors.turnSkillIds, skills, anchors, mismatches, log, toolContracts);
        if (restored.length) {
          const at = anchors.beforeTurnUser ? Math.min(lastUser ?? history.length, history.length) : history.length;
          const before = history.length;
          insertTransientSkillMessages(history, at, restored);
          if (lastUser !== null && at <= lastUser) lastUser += history.length - before;
        }
      }
      if (wsInjections !== null && wsInjections.afterUser.length > 0) {
        let at = lastUser !== null ? Math.min(lastUser + 1, history.length) : history.length;
        for (const wsMsg of wsInjections.afterUser) {
          history.splice(at, 0, wsMsg);
          at += 1;
        }
      }
      let content = '';
      let pendingThinking: string | null = null;
      const tools: [string | null, typeof blocks[number]][] = [];
      for (const block of blocks) {
        if (block.type === 'content') {
          content += block.content ?? '';
        } else if (block.type === 'thinking' && !continuing && block.status !== 'error') {
          if (block.content != null && block.content !== '') pendingThinking = pendingThinking === null ? block.content : `${pendingThinking}\n${block.content}`;
        } else if (isToolCallBlock(block)) {
          if (continuing && block.status !== 'success') {
            const failedReceipt = block.status === 'error' && (block.toolOutput != null
              || message._meta?.toolResults?.some(result => result.blockId === block.id && !result.success));
            if (!failedReceipt) continue;
          }
          // buildToolRoundMessages already replays this text before its tool call.
          // On resume, only a distinct partial answer belongs after the receipts.
          if (resumingMessage && replay.get(block.id)?.roundText === content) content = '';
          tools.push([pendingThinking, block]);
          pendingThinking = null;
        }
      }
      const thinking = tools.length ? pendingThinking : blocks.filter(b => b.type === 'thinking' && !continuing && b.status !== 'error').map(b => b.content ?? '').join('') || null;
      let override: string | null = null;
      let replayMultimodalParts: ReplayMultimodalSkeletonPart[] | null = null;
      if (message.role === 'user') {
        for (const block of blocks) {
          if (block.type !== 'content') continue;
          const value = replay.get(block.id)?.llmContent;
          if (value != null) {
            const decoded = decodeUserReplayLlmContent(value);
            const resumeUser = continuing && message.id === ctx.userMessageId;
            override = resumeUser && decoded.content !== null ? withoutReplayedMemoryDelta(decoded.content) : decoded.content;
            replayMultimodalParts = resumeUser ? decoded.multimodalParts?.map(part => part.type === 'text'
              ? { ...part, text: withoutReplayedMemoryDelta(part.text) } : part) ?? null : decoded.multimodalParts;
            break;
          }
        }
      }
      const context = media.contexts?.get(message.id);
      if (message.role === 'user') content = override ?? (context?.prefix ?? '') + content;
      let pending = anchors?.toolAnchored ?? [];
      if (message.role === 'assistant') {
        for (const [index, [reasoning, tool]] of tools.entries()) {
          const pair = buildToolRoundMessages(message._meta, replay.get(tool.id), tool, reasoning, !continuing);
          await restore(pair[1], tool, replay.get(tool.id));
          history.push(...pair);
          const callId = pair[1].tool_result!.call_id;
          const rest = [];
          for (const anchor of pending) {
            if ((anchor.roundLastToolCallId ?? anchor.toolCallId) !== callId) { rest.push(anchor); continue; }
            history.push(...rebuildAnchoredSkillMessagesGated(anchor.skillIds, skills, anchors, mismatches, log, toolContracts));
          }
          pending = rest;
          const anchoredWs = wsInjections?.byToolCallId.get(callId);
          if (anchoredWs !== undefined) {
            history.push(...anchoredWs);
            wsInjections!.byToolCallId.delete(callId);
          }
          log.debug(`[ChatV2::pipeline] Loaded tool call from history: tool=${tool.toolName ?? ''}, block_type=${tool.type}, block_id=${tool.id}, index=${index}, has_thinking=${reasoning !== null}`);
        }
        if (tools.length) for (const anchor of pending) {
          log.warn(`[ChatV2::pipeline] P1-8: tool-anchored skills ${JSON.stringify(anchor.skillIds)} did not match any tool_call_id (anchor=${anchor.toolCallId}); appending after tool messages`);
          history.push(...rebuildAnchoredSkillMessagesGated(anchor.skillIds, skills, anchors, mismatches, log, toolContracts));
        }
        if (wsInjections !== null && wsInjections.byToolCallId.size > 0) {
          for (const unmatched of wsInjections.byToolCallId.values()) {
            history.push(...unmatched);
          }
        }
      }
      const canonical = canonicalContentForHistory(message, activeArtifacts.get(message.id));
      const canonicalImageCount = canonical?.filter(part => part.type === 'image_ref').length ?? 0;
      const { uploads = [], documents = null } = media.files.get(message.id) ?? {};
      const { images, reconstructedMultimodal } =
        this.historyImages(message, uploads, context?.images ?? [], replayMultimodalParts, canonicalImageCount);
      if (content === '' && !images.length && reconstructedMultimodal === null && documents === null
        && (thinking === null || rustTrim(thinking) === '')) continue;
      const out = historyMessage(message.role, content === '' && message.role === 'user' ? '[用户发送了附件]' : content);
      out.thinking_content = thinking;
      out.multimodal_content = reconstructedMultimodal;
      out.image_base64 = reconstructedMultimodal !== null ? null : (images.length ? images : null);
      out.doc_attachments = documents;
      out.persistent_stable_id = message.persistentStableId ?? null;
      const metadata: Record<string, unknown> = {};
      if (canonical !== null) metadata.canonicalContent = canonical;
      if (message.role === 'assistant') {
        if (message._meta?.openai_responses_web_search_items?.length) metadata.openai_responses_web_search_items = structuredClone(message._meta.openai_responses_web_search_items);
        const item = message._meta?.responseReasoningItems?.__final_assistant__;
        if (!continuing && item !== undefined) metadata.openai_responses_reasoning_item = structuredClone(item);
      }
      out.metadata = Object.keys(metadata).length ? metadata : null;
      if (message.role === 'user') {
        lastUser = history.length;
        if (continuing && message.id === ctx.userMessageId) continuedUser = out;
      }
      history.push(out);
    }
    log.info(`[ChatV2::pipeline] Loaded ${history.length} messages from history for session=${ctx.sessionId}`);
    if (mismatches.length) {
      log.warn(`[ChatV2::pipeline] skill_digest_generation_signal: session_id=${ctx.sessionId}, mismatch_count=${mismatches.length}, skill_ids=${JSON.stringify(mismatches)} — history replay prefix drifted at these skill positions; requesting new available_skills prefix generation`);
      try {
        const generation = this.deps.getConnection().transaction(tx =>
          this.store.markAvailableSkillsSnapshotStaleWithConn(tx, ctx.sessionId), { behavior: 'immediate' });
        if (generation !== null) log.info(`[ChatV2::pipeline] skill_digest_generation_signal: available_skills catalog pending generation declared: session_id=${ctx.sessionId}, pending_generation=${generation}`);
        else log.debug(`[ChatV2::pipeline] skill_digest_generation_signal: session never froze an available_skills snapshot; nothing to regenerate (signal logged only): session_id=${ctx.sessionId}`);
      } catch (error) { log.warn(`[ChatV2::pipeline] skill_digest_generation_signal: failed to persist pending generation marker (signal degraded to log only, send not blocked): session_id=${ctx.sessionId}, error=${errorText(error)}`); }
    }
    if (summary !== null) history.unshift(summary);
    if (!validateToolChain(history, log)) repairToolChain(history, log);
    await this.applyAnchoredMicrocompact(ctx.sessionId, activeCompactionId, history);
    if (media.inline) history.push(media.inline);
    ctx.continuedUserIndex = continuedUser === null ? -1 : history.indexOf(continuedUser);
    ctx.chatHistory = projectToolDelivery(history, { authority: this.evidence, sessionId: ctx.sessionId,
      history: true, initial: ctx.studyContextResolution, memoryEnabled: ctx.options.memoryEnabled }).messages;
  }

  /** multi_variant.rs:2293 load_variant_chat_history — excludes this attempt's assistant and its source user. */
  async loadVariantChatHistory(sessionId: string, assistantMessageId: string | null, inferSource = true,
    execution?: PipelineContext, batch?: VariantHistoryBatch): Promise<LegacyChatMessage[]> {
    const log = this.deps.logger;
    log.debug(`[ChatV2::pipeline] Loading variant chat history for session=${sessionId}`);
    let vfs: SqlExecutor | null = null;
    try { vfs = this.deps.getVfsConnection(); }
    catch (error) { log.warn(`[ChatV2::pipeline] Failed to get vfs.db connection for variant history context_snapshot: ${errorText(error)}`); }
    // Siblings can finish prompt preparation on opposite sides of a sync.
    // Share only the initial read and its validity check within this send.
    // Media resolution and the compiled messages remain local to each model.
    const snapshot = batch?.snapshot !== undefined
      ? batch.snapshot : this.readHistory(sessionId, assistantMessageId, inferSource);
    if (batch) batch.snapshot = snapshot;
    if (execution) execution.checkHistory = snapshot?.check;
    const restore = createToolOutputReplay(sessionId, this.deps.runtimeRoots?.(), execution?.cancellationToken?.());
    if (!snapshot) {
      log.debug(`[ChatV2::pipeline] No variant chat history found for session=${sessionId}`);
      return [];
    }
    const { summary, activeCompactionId, messages, byMessage, replay, source } = snapshot;
    const media = await this.prepareMedia(messages, source, vfs, execution);
    const activeArtifacts = activeVariantArtifactsByUser(messages);
    log.debug(`[ChatV2::pipeline] Loading all ${messages.length} unsummarized variant messages`);
    const history: LegacyChatMessage[] = [];
    let lastUser: number | null = null;
    for (const message of messages) {
      const blocks = filterBlocksForActiveVariant(message, byMessage.get(message.id) ?? []);
      const wsInjections = message.role === 'assistant' ? partitionWorkspaceInjections(blocks) : null;
      if (wsInjections !== null && wsInjections.legacy.length > 0) {
        for (const wsMsg of wsInjections.legacy) {
          history.splice(Math.min(lastUser ?? history.length, history.length), 0, wsMsg);
          if (lastUser !== null) lastUser++;
        }
      }
      if (wsInjections !== null && wsInjections.afterUser.length > 0) {
        let at = lastUser !== null ? Math.min(lastUser + 1, history.length) : history.length;
        for (const wsMsg of wsInjections.afterUser) {
          history.splice(at, 0, wsMsg);
          at += 1;
        }
      }
      let content = blocks.filter(b => b.type === 'content').map(b => b.content ?? '').join('');
      const thinkingText = blocks.filter(b => b.type === 'thinking').map(b => b.content ?? '').join('');
      const thinking = thinkingText === '' ? null : thinkingText;
      const tools = blocks.filter(b => b.type === 'mcp_tool').sort((a, b) => (a as PersistenceBlock).blockIndex - (b as PersistenceBlock).blockIndex);
      let override: string | null = null;
      let replayMultimodalParts: ReplayMultimodalSkeletonPart[] | null = null;
      if (message.role === 'user') {
        for (const block of blocks) {
          if (block.type !== 'content') continue;
          const value = replay.get(block.id)?.llmContent;
          if (value != null) {
            const decoded = decodeUserReplayLlmContent(value);
            override = decoded.content;
            replayMultimodalParts = decoded.multimodalParts;
            break;
          }
        }
      }
      const context = media.contexts?.get(message.id);
      if (message.role === 'user') content = override ?? (context?.prefix ?? '') + content;
      if (message.role === 'assistant') {
        for (const [index, tool] of tools.entries()) {
          const pair = buildToolRoundMessages(message._meta, replay.get(tool.id), tool, null);
          await restore(pair[1], tool, replay.get(tool.id));
          history.push(...pair);
          const callId = pair[1].tool_result!.call_id;
          const anchoredWs = wsInjections?.byToolCallId.get(callId);
          if (anchoredWs !== undefined) {
            history.push(...anchoredWs);
            wsInjections!.byToolCallId.delete(callId);
          }
          log.debug(`[ChatV2::pipeline] Loaded variant tool call from history: tool=${tool.toolName ?? ''}, block_id=${tool.id}, index=${index}`);
        }
        if (wsInjections !== null && wsInjections.byToolCallId.size > 0) {
          for (const unmatched of wsInjections.byToolCallId.values()) {
            history.push(...unmatched);
          }
        }
      }
      const canonical = canonicalContentForHistory(message, activeArtifacts.get(message.id));
      const canonicalImageCount = canonical?.filter(part => part.type === 'image_ref').length ?? 0;
      const { uploads = [], documents = null } = media.files.get(message.id) ?? {};
      const { images, reconstructedMultimodal } =
        this.historyImages(message, uploads, context?.images ?? [], replayMultimodalParts, canonicalImageCount);
      if (content === '' && !images.length && reconstructedMultimodal === null && documents === null
        && (thinking === null || rustTrim(thinking) === '')) continue;
      const out = historyMessage(message.role, content === '' && message.role === 'user' ? '[用户发送了附件]' : content);
      out.thinking_content = thinking;
      out.multimodal_content = reconstructedMultimodal;
      out.image_base64 = reconstructedMultimodal !== null ? null : (images.length ? images : null);
      out.doc_attachments = documents;
      out.persistent_stable_id = message.persistentStableId ?? null;
      out.metadata = canonical === null ? null : { canonicalContent: canonical };
      if (message.role === 'user') lastUser = history.length;
      history.push(out);
    }
    log.info(`[ChatV2::pipeline] Loaded ${history.length} variant messages from history for session=${sessionId}`);
    if (!validateToolChain(history, log)) repairToolChain(history, log);
    if (summary !== null) history.unshift(structuredClone(summary));
    await this.applyAnchoredMicrocompact(sessionId, activeCompactionId, history);
    if (media.inline) history.push(media.inline);
    return projectToolDelivery(history, { authority: this.evidence, sessionId, history: true }).messages;
  }
}

export interface VariantHistoryBatch {
  snapshot?: ReturnType<PipelineHistoryLoader['readHistory']>;
}

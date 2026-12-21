/**
 * `chat_v2_retry_variant` (Rust `chat_v2/handlers/variant_handlers.rs:154-188,235-516,877-1282`).
 * The command awaits the L03 variant-retry execution; L04 owns validation, the
 * variant reset, the session lock and the `session:variant` cancel registration.
 */
import type { WindowRef } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { SendContextRef, SendOptions } from '../../../../contracts/ipc/generated/_shared.ts';
import type { BackendSendOptions } from '../../chat-pipeline/api.ts';
import { blocksToContent } from '../../agent-workspace/portable.ts';
import type { VfsContextRefData } from '../../agent-workspace/api.ts';
import type { ChatMessage, ChatV2Database, SharedContext, VariantMeta } from '../api.ts';
import { decodeUtf8Strict, rustTrim } from '../../../platform/util/index.ts';
import { deleteBlock } from '../repository/blocks.ts';
import { readRetryBlocks, readRetryQuestion, readRetryReply, reserveRetryVariants,
  type RetryPatch } from '../repository/variant-retry.ts';
import { databaseOperation } from '../repository/errors.ts';
import { ChatV2Error } from './error.ts';
import { errorText, type ChatLogger } from './logger.ts';
import { ensureSessionWritable } from './handlers.ts';
import { KILL_SWITCH_BLOCKED_MESSAGE, StreamGuard, type ChatV2State } from './state.ts';
import { isModelMultimodal, type SendModelLookup } from './send-message.ts';
import type { AttachmentInput } from './user-message-builder.ts';
import { canRetryVariant, resolveRetryOptions, VARIANT_STATUS } from './variant-actions.ts';
import { applyOriginalSkillSnapshotOverrides, resolveSnapshotGroups, snapshotEntries } from './context-restore.ts';
import { contextRefToSendRef } from './context-snapshot.ts';
import { prepareRetryAttachments, retryImage, type RetryAttachmentDeps } from './retry-attachments.ts';
import { toBase64, fromBase64 } from '../../../platform/crypto/encoding.ts';

/** Rust pipeline/multi_variant.rs `execute_variant_retry`; published by L03 as `executeVariantRetry`. */
export interface VariantRetryPipelinePort {
  executeVariantRetry(window: WindowRef, sessionId: string, messageId: string, variantId: string,
    modelId: string, userContent: string, userAttachments: AttachmentInput[], sharedContext: SharedContext,
    options: BackendSendOptions, cancellation: AbortSignal, retryRefs?: SendContextRef[]): Promise<void>;
}

/** pipeline/constants.rs:109 `VariantRetrySpec`. */
export interface VariantRetrySpec {
  variantId: string; modelId: string; configId: string; isMultimodal: boolean; meta: VariantMeta | null;
}
/** pipeline/multi_variant.rs:2831 `execute_variants_retry_batch` (requested from L03 as `executeVariantsRetryBatch`). */
export interface VariantsRetryBatchPipelinePort {
  executeVariantsRetryBatch(window: WindowRef, sessionId: string, messageId: string, variants: VariantRetrySpec[],
    userContent: string, userAttachments: AttachmentInput[], sharedContext: SharedContext, options: BackendSendOptions,
    cancellation: AbortSignal, state: ChatV2State | null, retryRefs?: SendContextRef[]): Promise<void>;
}

/** L05 `resolve_context_ref_data_to_content` result surface (vfs_resolver.rs ResolvedContent). */
export interface ResolvedContentLike { textContents: string[]; imageBase64List: string[] }

export interface VariantRetryDeps {
  deviceId?: string;
  database: ChatV2Database;
  state: ChatV2State;
  pipeline: VariantRetryPipelinePort;
  llm: SendModelLookup;
  resources: RetryAttachmentDeps;
  resolveContextRefDataToContent(data: VfsContextRefData, isMultimodal: boolean): Promise<ResolvedContentLike>;
  log: ChatLogger;
}

/** STANDARD engine: canonical padding and trailing bits, then `String::from_utf8`. */
function decodeBase64Text(data: string): string | null {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
  const bytes = fromBase64(data);
  if (toBase64(bytes) !== data) return null;
  try { return decodeUtf8Strict(bytes); } catch { return null; }
}

/** variant_handlers.rs:357-403: data: URLs become inline base64 / decoded text. */
function baseUserAttachments(message: ChatMessage): AttachmentInput[] {
  const attachments = message.attachments ?? [];
  if (!Array.isArray(attachments) || attachments.some(a => typeof a?.name !== 'string'
    || typeof a.mimeType !== 'string' || (a.previewUrl != null && typeof a.previewUrl !== 'string'))) {
    throw new ChatV2Error('Validation', 'The original attachments are incomplete. Reopen the conversation and retry.');
  }
  return attachments.map(attachment => {
    let base64Content: string | null = null;
    let textContent: string | null = null;
    const url = attachment.previewUrl;
    if (url != null && url.startsWith('data:')) {
      const part = url.split(',')[1];
      const isText = attachment.mimeType.startsWith('text/') || attachment.mimeType === 'application/json'
        || attachment.mimeType === 'application/xml';
      if (isText) textContent = part === undefined ? null : decodeBase64Text(part);
      else base64Content = part ?? null;
    }
    return { name: attachment.name, mimeType: attachment.mimeType, base64Content, textContent, metadata: null };
  });
}

/** Model lookup and VFS resolution do not accept an AbortSignal. Release the
 * command promptly when the last version awaiting this particular read stops. */
async function whilePreparing<T>(signals: AbortSignal[], work: () => Promise<T>): Promise<T | null> {
  const active = signals.filter(signal => !signal.aborted);
  if (!active.length) return null;
  let stop: () => void;
  const cancelled = new Promise<null>(resolve => {
    stop = () => { if (active.every(signal => signal.aborted)) resolve(null); };
    for (const signal of active) signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([cancelled, work()]); }
  finally { for (const signal of active) signal.removeEventListener('abort', stop!); }
}

/** `resolve_context_snapshot_for_variant_retry` (variant_handlers.rs:1175-1282). */
async function resolveContextSnapshotForVariantRetry(
  deps: Pick<VariantRetryDeps, 'resources' | 'resolveContextRefDataToContent' | 'log'>, message: ChatMessage,
  originalContent: string, isMultimodal: boolean, signals: AbortSignal[]): Promise<{
    content: string; attachments: AttachmentInput[]; refs: SendContextRef[]; verify?(): void;
  }> {
  const { log } = deps;
  const refs = message._meta?.contextSnapshot?.userRefs ?? [];
  if (!Array.isArray(refs) || refs.some(ref => typeof ref?.resourceId !== 'string' || typeof ref.hash !== 'string')) {
    throw new ChatV2Error('Validation', 'The original references are incomplete. Reopen the conversation and retry.');
  }
  if (!rustTrim(originalContent)) {
    const prepared = await whilePreparing(signals, () =>
      prepareRetryAttachments(deps.resources, message, isMultimodal, 'variant')).catch(error => {
      if (error instanceof ChatV2Error) throw error;
      throw new ChatV2Error('Other', 'Could not load the original references. Check the attachments and retry.');
    });
    if (!prepared) throw new ChatV2Error('Cancelled');
    return { content: originalContent, attachments: [], ...prepared };
  }
  if (!refs.length) return { content: originalContent, attachments: [], refs: [] };
  let conn: SqlExecutor;
  try { conn = deps.resources.getConnection(); }
  catch (error) {
    log.warn(`[ChatV2::VariantHandler] Failed to get vfs.db connection for context snapshot: ${errorText(error)}`);
    return { content: originalContent, attachments: [], refs: [] };
  }
  const texts: string[] = [];
  const images: string[] = [];
  const imageRefs: SendContextRef[] = [];
  const entries = snapshotEntries(deps.resources, conn, refs, log);
  const groups = entries.flatMap(entry => entry.data ?? []);
  const resolved = await whilePreparing(signals, () => resolveSnapshotGroups<ResolvedContentLike>(
    deps.resources, groups, isMultimodal, data => deps.resolveContextRefDataToContent(data, isMultimodal),
    (members, group) => {
      const result = blocksToContent([], '');
      members.forEach((blocks, i) => result.merge(blocksToContent(blocks, group.refs[i]!.name)));
      return result;
    },
  )).catch(error => {
    if (error instanceof ChatV2Error) throw error;
    log.warn(`[ChatV2::VariantHandler] Failed to restore the original references: ${errorText(error)}`);
    throw new ChatV2Error('Other', 'Could not load the original references. Check the attachments and retry.');
  });
  if (!resolved) throw new ChatV2Error('Cancelled');
  for (const { ref: contextRef, resource, data: refData, current } of entries) {
    if (!current() || resource.data == null) continue;
    const data = resource.data;
    if (refData !== null) {
      const content = resolved.get(refData)!;
      texts.push(...content.textContents);
      images.push(...content.imageBase64List);
      // This legacy path already merged the text. Give the compiler only
      // the original images, under their original resource identity.
      const blocks = content.imageBase64List.flatMap(retryImage);
      if (blocks.length) imageRefs.push(contextRefToSendRef(contextRef, blocks));
    } else if (['note', 'translation', 'essay'].includes(contextRef.typeId)) {
      if (data !== '') {
        const title = resource.metadata?.title ?? contextRef.typeId;
        texts.push(`<injected_context>\n[${title}]\n${data}\n</injected_context>`);
      }
    } else {
      log.debug(`[ChatV2::VariantHandler] Unsupported context ref type for inline content: ${contextRef.typeId}`);
    }
  }
  const merged = texts.length === 0 ? originalContent : `${texts.join('\n\n')}\n\n---\n\n${originalContent}`;
  return { content: merged, refs: imageRefs, attachments: images.map((base64, index) => ({
    name: `context_image_${index + 1}`, mimeType: 'image/png', base64Content: base64, textContent: null, metadata: null })) };
}

/** variant_handlers.rs:421-445 / 752-774. */
function sharedContextFor(message: ChatMessage): SharedContext {
  if (message.sharedContext != null) return structuredClone(message.sharedContext);
  const sources = message._meta?.sources;
  if (sources == null) return {};
  return { ragSources: sources.rag ?? null, memorySources: sources.memory ?? null, graphSources: sources.graph ?? null,
    webSearchSources: sources.webSearch ?? null, multimodalSources: sources.multimodal ?? null,
    ragBlockId: null, memoryBlockId: null, graphBlockId: null, webSearchBlockId: null, multimodalBlockId: null };
}

export interface VariantsRetryDeps extends Omit<VariantRetryDeps, 'pipeline'> { pipeline: VariantsRetryBatchPipelinePort }

type RetryRequest =
  | { batch: false; deps: VariantRetryDeps; modelOverride: string | null }
  | { batch: true; deps: VariantsRetryDeps };

function ensureReplyIdle(message: ChatMessage) {
  if (message.variants?.some(v => v.status === VARIANT_STATUS.PENDING || v.status === VARIANT_STATUS.STREAMING)) {
    throw new ChatV2Error('Other', 'Please wait for this reply to finish or cancel it before retrying a version.');
  }
}

function readRetryInput(request: RetryRequest, sessionId: string, messageId: string, ids: readonly string[], busy: string) {
  const { state, database } = request.deps;
  return databaseOperation(() => database.getConnSafe().transaction(tx => {
    const { message } = readRetryReply(tx, sessionId, messageId, request.batch);
    if (state.killSwitch.isTripped()) throw new ChatV2Error('Other', KILL_SWITCH_BLOCKED_MESSAGE);
    if (state.hasActiveStream(sessionId)) throw new ChatV2Error('Other', busy);
    const blockIds: string[] = [];
    const specs: VariantRetrySpec[] = ids.map(variantId => {
      const variant = message.variants?.find(candidate => candidate.id === variantId);
      if (!variant) throw new ChatV2Error('VariantNotFound', variantId);
      if (variant.status === VARIANT_STATUS.STREAMING) throw new ChatV2Error('VariantAlreadyStreaming', variantId);
      if (!canRetryVariant(variant) && !(request.batch && variant.status === VARIANT_STATUS.SUCCESS)) {
        throw new ChatV2Error('VariantCannotRetry', [variantId, variant.status]);
      }
      const override = request.batch ? null : request.modelOverride;
      const configId = override ?? variant.configId ?? variant.modelId;
      if (typeof configId !== 'string' || !configId.trim() || typeof variant.modelId !== 'string') {
        throw new ChatV2Error('Validation', 'This version has no model. Choose another model and try again.');
      }
      const meta = variant.meta;
      if ([meta?.skillRuntimeBefore, meta?.skillRuntimeAfter, meta?.skillSnapshotBefore, meta?.skillSnapshotAfter]
        .some(value => value != null && (typeof value !== 'object' || Array.isArray(value)))) {
        throw new ChatV2Error('Validation', 'This reply has invalid skill settings. Choose a different version.');
      }
      for (const id of variant.blockIds) blockIds.push(id);
      return { variantId, modelId: request.batch ? variant.modelId : configId, configId,
        isMultimodal: false, meta: meta ?? null };
    });
    ensureReplyIdle(message);
    return { message, specs, question: readRetryQuestion(tx, message), blocks: readRetryBlocks(tx, messageId, blockIds) };
  }));
}

function changed(): never {
  throw new ChatV2Error('Validation', 'The question or reply changed. Reopen the conversation and retry the current version.');
}

function retryOptions(message: ChatMessage, primary: VariantRetrySpec, batch: boolean, override: SendOptions | null) {
  const saved = message._meta?.chatParams;
  const options = resolveRetryOptions(saved !== null && typeof saved === 'object' && !Array.isArray(saved)
    ? saved as Record<string, unknown> : null, primary.configId, override);
  try {
    return applyOriginalSkillSnapshotOverrides(options, batch ? message._meta : primary.meta, batch ? null : message._meta);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new ChatV2Error('Validation', 'This reply has invalid skill settings. Choose a different version.');
  }
}

/** Re-read the turn after all awaits. A sibling may have gained or lost a
 * reference during preparation, so calculate ownership from the current row. */
function resetRetryVariants(request: RetryRequest, original: ReturnType<typeof readRetryInput>,
  targets: readonly VariantRetrySpec[]): void {
  const { id, sessionId } = original.message;
  databaseOperation(() => request.deps.database.getConnSafe().transaction(tx => {
    ensureSessionWritable(tx, sessionId);
    const { message, stored } = readRetryReply(tx, sessionId, id, request.batch);
    ensureReplyIdle(message);
    if (message.persistentStableId !== original.message.persistentStableId || message.supersedes !== original.message.supersedes
      || message.parentId !== original.message.parentId || message.timestamp !== original.message.timestamp
      || message.activeVariantId !== original.message.activeVariantId
      || JSON.stringify(message._meta) !== JSON.stringify(original.message._meta)
      || JSON.stringify(message.sharedContext) !== JSON.stringify(original.message.sharedContext)
      || JSON.stringify(readRetryQuestion(tx, message)) !== JSON.stringify(original.question)) changed();

    const patches: RetryPatch[] = [];
    const removed = new Set<string>();
    const selected = new Set(targets.map(target => target.variantId));
    for (const { variantId, modelId } of targets) {
      const index = stored.variants.findIndex(v => v.id === variantId);
      const variant = message.variants?.[index];
      if (!variant) throw new ChatV2Error('VariantNotFound', variantId);
      const previous = original.message.variants?.find(v => v.id === variantId);
      if (JSON.stringify(variant) !== JSON.stringify(previous)) changed();
      for (const blockId of variant.blockIds) removed.add(blockId);
      patches.push({ index, modelId, replaceConfig: !request.batch && request.modelOverride != null && variant.configId != null });
    }
    for (const version of stored.variants) {
      if (selected.has(version.id)) continue;
      for (const blockId of version.blockIds) removed.delete(blockId);
    }
    for (const blockId of stored.sharedIds) removed.delete(blockId);
    const owned = [...removed].filter(blockId => stored.ownedIds.has(blockId));
    const current = readRetryBlocks(tx, id, owned);
    for (const blockId of owned) {
      if (current.get(blockId) !== original.blocks.get(blockId)) changed();
      deleteBlock(tx, blockId);
    }
    reserveRetryVariants(tx, id, patches, stored.blockIds.filter(blockId => !removed.has(blockId)), request.deps.deviceId);
  }, { behavior: 'immediate' }));
}

/** Both commands own the session and per-version stop buttons throughout
 * preparation. L03 takes over each batch key synchronously at pipeline entry. */
async function retry(request: RetryRequest, sessionId: string, messageId: string, ids: readonly string[],
  optionsOverride: SendOptions | null, window: WindowRef): Promise<null> {
  const { deps } = request;
  const { state, log } = deps;
  const busy = `Cannot retry ${request.batch ? 'variants' : 'variant'} while session is streaming. Please wait for completion or cancel first.`;
  const original = readRetryInput(request, sessionId, messageId, ids, busy);
  const { message, specs, question } = original;
  const session = state.tryRegisterStreamOwned(sessionId);
  if (!session) throw new ChatV2Error('Other', busy);
  const guards = [new StreamGuard(state, sessionId, session)];
  const children = new Map<string, AbortController>();
  const stop = () => { for (const child of children.values()) child.abort(); };
  session.token.signal.addEventListener('abort', stop, { once: true });
  try {
    for (const { variantId } of specs) {
      const key = `${sessionId}:${variantId}`;
      const child = state.tryRegisterStreamOwned(key);
      if (!child) throw new ChatV2Error('Other', busy);
      children.set(variantId, child.token);
      guards.push(new StreamGuard(state, key, child));
    }
    const active = () => {
      if (!state.registrationForToken(sessionId, session.token)) throw new ChatV2Error('Cancelled');
      const remaining = specs.filter(({ variantId }) =>
        state.registrationForToken(`${sessionId}:${variantId}`, children.get(variantId)!));
      if (!remaining.length) throw new ChatV2Error('Cancelled');
      return remaining;
    };
    for (const spec of specs) {
      spec.isMultimodal = await whilePreparing([children.get(spec.variantId)!.signal],
        () => isModelMultimodal(deps.llm, spec.configId, log)) ?? false;
    }
    const remaining = active();
    const restored = await resolveContextSnapshotForVariantRetry(
      deps, question.message, question.content, remaining.every(spec => spec.isMultimodal),
      remaining.map(spec => children.get(spec.variantId)!.signal));
    const targets = active();
    const primary = targets[0]!;
    restored.verify?.();
    const attachments = [...baseUserAttachments(question.message), ...restored.attachments];
    const sharedContext = sharedContextFor(message);
    const send = { ...retryOptions(message, primary, request.batch, optionsOverride), streamGeneration: session.generation };
    resetRetryVariants(request, original, targets);
    if (request.batch) {
      await request.deps.pipeline.executeVariantsRetryBatch(window, sessionId, messageId, targets, restored.content,
        attachments, sharedContext, send, session.token.signal, state, restored.refs);
    } else {
      await request.deps.pipeline.executeVariantRetry(window, sessionId, messageId, primary.variantId, primary.modelId,
        restored.content, attachments, sharedContext, send, children.get(primary.variantId)!.signal, restored.refs);
    }
    return null;
  } finally {
    session.token.signal.removeEventListener('abort', stop);
    for (const guard of guards) guard.dispose();
  }
}

export async function retryVariantAction(deps: VariantRetryDeps, requesterSessionId: string, messageId: string,
  variantId: string, modelOverride: string | null, optionsOverride: SendOptions | null, window: WindowRef): Promise<null> {
  return retry({ batch: false, deps, modelOverride }, requesterSessionId, messageId, [variantId], optionsOverride, window);
}

export async function retryVariantsAction(deps: VariantsRetryDeps, requesterSessionId: string, messageId: string,
  variantIds: readonly string[], optionsOverride: SendOptions | null, window: WindowRef): Promise<null> {
  if (!variantIds.length) throw new ChatV2Error('Validation', 'No variant IDs provided for retry');
  return retry({ batch: true, deps }, requesterSessionId, messageId, [...new Set(variantIds)], optionsOverride, window);
}

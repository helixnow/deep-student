/**
 * Variant management. Rust source: `chat_v2/handlers/variant_handlers.rs`.
 * Retry commands need the LLM pipeline and stay unregistered here; switch,
 * delete and cancel are pure DB/state transitions.
 */
import type { ChatMessage, DeleteVariantResult, Variant } from '../api.ts';
import type { SendOptions } from '../../../../contracts/ipc/generated/_shared.ts';
import type { ChatV2State } from '../api.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { stringifyJsonLossless } from '../../../platform/util/lossless-json.ts';
import { ChatV2Error } from './error.ts';
import { ensureSessionWritable } from './handlers.ts';
import { deleteBlock } from '../repository/blocks.ts';
import { databaseOperation } from '../repository/errors.ts';
import { getSessionMessages } from '../repository/messages.ts';
import { deleteVariantAt, loadVariantMutation, setActiveVariant, setVariantSkills,
  type StoredVariant } from '../repository/variant-mutations.ts';
import { incrementSkillVersion, parseSkillState, sortedSkillIds, type SkillState } from './session-skill-state.ts';
import type { ChatLogger } from './logger.ts';

export const VARIANT_STATUS = {
  PENDING: 'pending', STREAMING: 'streaming', SUCCESS: 'success',
  ERROR: 'error', CANCELLED: 'cancelled', INTERRUPTED: 'interrupted',
} as const;

/** `Variant::can_activate` (types.rs:1027-1029). */
export function canActivateVariant(variant: Pick<Variant, 'status'>): boolean {
  return variant.status !== VARIANT_STATUS.ERROR;
}

/** `Variant::can_retry` (types.rs:1032-1034). */
export function canRetryVariant(variant: Variant): boolean {
  return variant.status === VARIANT_STATUS.ERROR || variant.status === VARIANT_STATUS.CANCELLED;
}

/** `ChatMessage::get_variant` (types.rs:1705-1707). */
export function getVariant(message: ChatMessage, variantId: string): Variant | undefined {
  return message.variants?.find(variant => variant.id === variantId);
}

/** `session_skill_state_from_snapshot` (variant_handlers.rs:70-87). */
export function sessionSkillStateFromSnapshot(snapshot: {
  manualPinnedSkillIds?: string[]; modeRequiredBundleIds?: string[];
  agenticSessionSkillIds?: string[]; branchLocalSkillIds?: string[];
  effectiveAllowedExternalServers?: string[];
  version: number | bigint;
}): SkillState {
  const agentic = sortedSkillIds(snapshot.agenticSessionSkillIds ?? []);
  return {
    manualPinnedSkillIds: snapshot.manualPinnedSkillIds ?? [],
    modeRequiredBundleIds: snapshot.modeRequiredBundleIds ?? [],
    agenticSessionSkillIds: [...new Set(agentic)],
    branchLocalSkillIds: [],
    effectiveAllowedExternalServers: snapshot.effectiveAllowedExternalServers ?? [],
    version: incrementSkillVersion(snapshot.version),
    legacyMigrated: false,
  };
}

function syncSessionSkillStateFromVariant(db: SqlExecutor, sessionId: string, variant: StoredVariant): void {
  if (variant.skillSnapshot == null) return;
  const snapshot = parseSkillState(stringifyJsonLossless(variant.skillSnapshot));
  if (!snapshot) throw new ChatV2Error('Validation', 'This reply has invalid skill settings. Choose a different version.');
  setVariantSkills(db, sessionId, sessionSkillStateFromSnapshot(snapshot));
}

/** An explicitly empty (e.g. cancelled) reply is valid. A reply whose referenced
 * blocks are all unavailable must not silently displace a readable answer. */
function available(variant: StoredVariant, ownedIds: Set<string>): boolean {
  return !variant.blockIds.length || variant.blockIds.some(id => ownedIds.has(id));
}

/** `chat_v2_switch_variant` / `switch_variant_impl` (variant_handlers.rs:153-219). */
export function switchVariantAction(
  db: DatabaseHandle, sessionId: string, messageId: string, variantId: string, log?: ChatLogger,
): void {
  databaseOperation(() => db.transaction(tx => {
    ensureSessionWritable(tx, sessionId);
    const message = loadVariantMutation(tx, sessionId, messageId, 'switch');
    const variant = message.variants.find(v => v.id === variantId);
    if (!variant) throw new ChatV2Error('VariantNotFound', variantId);
    if (!canActivateVariant(variant)) throw new ChatV2Error('VariantCannotActivateFailed', variantId);
    if (!available(variant, message.ownedIds)) {
      throw new ChatV2Error('Validation', 'This reply is unavailable. Reopen the conversation or choose another version.');
    }
    if (message.activeVariantId === variantId) return;
    // Preserve the pending reservation. Retry commit checks whether this
    // selection changed before auto-activating the generated answer.
    setActiveVariant(tx, messageId, variantId);
    syncSessionSkillStateFromVariant(tx, sessionId, variant);
  }, { behavior: 'immediate' }));
  log?.info(`[ChatV2::VariantHandler] Variant switched: message_id=${messageId}, variant_id=${variantId}`);
}

/** Match the history viewer when an old message has no current selection. */
function replacement(variants: StoredVariant[], ownedIds: Set<string>): StoredVariant {
  const availableVariants = variants.filter(v => available(v, ownedIds));
  const choices = availableVariants.length ? availableVariants : variants;
  if (choices.every(v => v.versioned)) {
    return choices.findLast(canActivateVariant) ?? choices[choices.length - 1]!;
  }
  return choices.find(v => v.status === VARIANT_STATUS.SUCCESS)
    ?? choices.find(v => v.status === VARIANT_STATUS.CANCELLED)
    ?? choices.find(canActivateVariant) ?? choices[0]!;
}

/** `chat_v2_delete_variant` / `delete_variant_impl` (variant_handlers.rs:224-390). */
export function deleteVariantAction(
  db: DatabaseHandle, sessionId: string, messageId: string, variantId: string, _log?: ChatLogger,
): DeleteVariantResult {
  return databaseOperation(() => db.transaction(tx => {
    ensureSessionWritable(tx, sessionId);
    const message = loadVariantMutation(tx, sessionId, messageId, 'delete');
    const index = message.variants.findIndex(v => v.id === variantId);
    const target = message.variants[index];
    if (!target) throw new ChatV2Error('VariantNotFound', variantId);
    if (message.variants.length <= 1) throw new ChatV2Error('VariantCannotDeleteLast');
    if (target.status === VARIANT_STATUS.STREAMING) {
      throw new ChatV2Error('Other',
        'Cannot delete a streaming variant. Please wait for completion or cancel it first.');
    }
    if (message.variants.some(v => v.status === VARIANT_STATUS.PENDING || v.status === VARIANT_STATUS.STREAMING)) {
      throw new ChatV2Error('Other', 'Please wait for this reply to finish or cancel it before deleting a version.');
    }

    const remaining = message.variants.filter(v => v.id !== variantId);
    const removed = new Set(target.blockIds);
    for (const sibling of remaining) {
      for (const id of sibling.blockIds) removed.delete(id);
    }
    for (const id of message.sharedIds) removed.delete(id);
    for (const id of removed) {
      if (message.ownedIds.has(id)) deleteBlock(tx, id);
    }

    const current = remaining.find(v => v.id === message.activeVariantId);
    const active = current ?? replacement(remaining, message.ownedIds);
    deleteVariantAt(tx, messageId, index, active.id, message.blockIds.filter(id => !removed.has(id)),
      remaining.length === 1 && active.status === VARIANT_STATUS.SUCCESS);
    if (!current) syncSessionSkillStateFromVariant(tx, sessionId, active);
    return { deletedVariantId: variantId, remainingCount: remaining.length, newActiveVariantId: current ? null : active.id };
  }, { behavior: 'immediate' }));
}

/** `ensure_variant_belongs_to_session` (variant_handlers.rs:1139-1158). */
function ensureVariantBelongsToSession(db: DatabaseHandle, sessionId: string, variantId: string, log?: ChatLogger): void {
  const messages = getSessionMessages(db, sessionId, log);
  const found = messages.some(message => message.variants?.some(variant => variant.id === variantId) ?? false);
  if (!found) {
    throw new ChatV2Error('Validation', `Variant ${variantId} does not belong to session ${sessionId}`);
  }
}

/** `chat_v2_cancel_variant` / `cancel_variant_impl` (variant_handlers.rs:1085-1123). */
export function cancelVariantAction(
  db: DatabaseHandle, state: ChatV2State, sessionId: string, variantId: string,
  log?: ChatLogger,
): void {
  log?.info(`[ChatV2::VariantHandler] cancel_variant: session_id=${sessionId}, variant_id=${variantId}`);
  ensureVariantBelongsToSession(db, sessionId, variantId, log);
  if (state.cancelStream(`${sessionId}:${variantId}`)) {
    log?.info(`[ChatV2::VariantHandler] CancellationToken cancelled: session_id=${sessionId}, variant_id=${variantId}`);
  } else log?.debug(`[ChatV2::VariantHandler] No active CancellationToken for session_id=${sessionId}, variant_id=${variantId}`);
}

/**
 * `resolve_retry_options` (variant_handlers.rs:106-162). Saved chat params are
 * only read when the frontend did not pass a full options object.
 */
export function resolveRetryOptions(
  savedChatParams: Record<string, unknown> | null | undefined,
  modelId: string,
  optionsOverride: SendOptions | null | undefined,
): SendOptions {
  if (optionsOverride !== null && optionsOverride !== undefined) {
    const options: SendOptions = {
      ...optionsOverride,
      modelId,
      model2OverrideId: modelId,
      parallelModelIds: null,
    };
    if (options.replayMode !== null && options.replayMode !== undefined) options.temperature = 0;
    return options;
  }
  const options: SendOptions = { modelId, model2OverrideId: modelId };
  if (savedChatParams !== null && savedChatParams !== undefined) {
    const temperature = savedChatParams.temperature;
    if (typeof temperature === 'number') options.temperature = temperature;
    const maxTokens = savedChatParams.maxTokens;
    if (typeof maxTokens === 'number' && Number.isInteger(maxTokens) && maxTokens >= 0) {
      options.maxTokens = Number(BigInt.asUintN(32, BigInt(maxTokens)));
    }
    const enableThinking = savedChatParams.enableThinking;
    if (typeof enableThinking === 'boolean') options.enableThinking = enableThinking;
    const reasoningEffort = savedChatParams.reasoningEffort;
    if (typeof reasoningEffort === 'string') options.reasoningEffort = reasoningEffort;
    const thinkingBudget = savedChatParams.thinkingBudget;
    if (typeof thinkingBudget === 'number' && Number.isInteger(thinkingBudget)) {
      options.thinkingBudget = Number(BigInt.asIntN(32, BigInt(thinkingBudget)));
    }
  }
  if (options.replayMode !== null && options.replayMode !== undefined) options.temperature = 0;
  return options;
}

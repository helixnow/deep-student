import i18n from 'i18next';
import { invoke } from '@tauri-apps/api/core';
import type { AttachmentMeta } from '../../types/message';
import type { ContextRef } from '../../../resources/types';
import type {
  BranchSessionResult,
  EditMessageResult,
  RetryMessageResult,
} from '../../../adapters/types';
import type {
  AuthorityMode,
  BlockingInteraction,
  ChatStore,
  DeliverInboxCallback,
  GoalRecord,
  PermissionPreset,
} from '../../types';
import type { ChatStoreState, GetState, SetState } from '../types';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { eventRegistry, type EventHandler } from '../../../registry/eventRegistry';
import { isStoreSubagentSession } from '../../subagentSession';
import { rememberPermissionPreset } from '../../session/permissionPresetDefaults';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

let planGateHandlerRegistered = false;

export function ensurePlanGateEventHandlerRegistered(): void {
  if (planGateHandlerRegistered) return;
  planGateHandlerRegistered = true;

  const planGateEventHandler: EventHandler = {
    onStart: (store: ChatStore, _messageId: string, payload: Record<string, unknown>): string => {
      const planId = String(payload.planId ?? '');
      const toolCallId = String(payload.toolCallId ?? '');
      store.handlePlanGateRequest({
        planId,
        toolCallId,
        toolName: String(payload.toolName ?? ''),
        summary: String(payload.summary ?? ''),
        timeoutSeconds: Number(payload.timeoutSeconds ?? 60) || 60,
        arguments: (payload.arguments as Record<string, unknown> | undefined) ?? {},
      });
      return `plan_gate_${toolCallId || planId}`;
    },
    onEnd: (store: ChatStore): void => {
      store.clearPlanGate();
    },
    onError: (store: ChatStore): void => {
      store.clearPlanGate();
    },
  };

  eventRegistry.register('plan_gate', planGateEventHandler);
}

export function blockingInteractionPatch(interaction: BlockingInteraction | null): {
  pendingBlockingInteraction: BlockingInteraction | null;
  pendingApprovalRequest: ChatStore['pendingApprovalRequest'];
} {
  if (interaction && interaction.kind === 'tool_approval') {
    const { kind: _kind, runtimeScope: _runtimeScope, ...legacy } = interaction;
    void _kind;
    void _runtimeScope;
    return { pendingBlockingInteraction: interaction, pendingApprovalRequest: legacy };
  }
  return { pendingBlockingInteraction: interaction, pendingApprovalRequest: null };
}

export function createToolApprovalSlice(
  set: SetState,
  getState: GetState,
) {
  return {
    setBlockingInteraction: (interaction: BlockingInteraction | null): void => {
      set(blockingInteractionPatch(interaction));
      if (interaction) {
        console.log('[ChatStore] setBlockingInteraction:', interaction.kind, 'toolCallId' in interaction ? interaction.toolCallId : interaction.blockId);
      }
    },

    clearBlockingInteraction: (): void => {
      set(blockingInteractionPatch(null));
      console.log('[ChatStore] clearBlockingInteraction');
    },

    setPendingApproval: (request: {
      toolCallId: string;
      toolName: string;
      arguments: Record<string, unknown>;
      sensitivity: 'low' | 'medium' | 'high';
      description: string;
      timeoutSeconds: number;
      resolvedStatus?: 'approved' | 'rejected' | 'timeout' | 'expired' | 'error';
      resolvedReason?: string;
    } | null): void => {
      if (!request) {
        set(blockingInteractionPatch(null));
        return;
      }
      set(blockingInteractionPatch({ kind: 'tool_approval', ...request }));
    },

    clearPendingApproval: (): void => {
      set(blockingInteractionPatch(null));
    },

    setAuthorityMode: async (mode: AuthorityMode): Promise<void> => {
      const sessionId = getState().sessionId;
      if (!sessionId) {
        console.warn('[ChatStore] setAuthorityMode: no sessionId');
        return;
      }
      await invoke('chat_v2_set_authority_mode', { sessionId, mode });
      const prevMeta = getState().sessionMetadata ?? {};
      set({
        authorityMode: mode,
        authorityAskBlockedHint: false,
        sessionMetadata: {
          ...prevMeta,
          authorityMode: mode,
          authority_mode: mode,
          ...(mode === 'plan' ? {} : { plan: undefined }),
        },
      });
    },

    setPermissionPreset: async (preset: PermissionPreset, confirm?: boolean): Promise<void> => {
      const sessionId = getState().sessionId;
      if (!sessionId) return;
      set({ permissionPresetSyncing: true });
      try {
        const session = await invoke<{ metadata?: Record<string, unknown> }>(
          'chat_v2_set_permission_preset',
          { sessionId, preset, confirm: confirm === true ? true : null },
        );
        rememberPermissionPreset(preset);
        const ackedMeta = (session?.metadata ?? null) as Record<string, unknown> | null;
        const prevMeta = getState().sessionMetadata ?? {};
        set({
          permissionPreset: preset,
          sessionMetadata: {
            ...prevMeta,
            ...(ackedMeta ?? {}),
            permissionPreset: preset,
            permission_preset: preset,
          },
        });
      } catch (error) {
        console.error('[ChatV2:Store] setPermissionPreset failed:', preset, error);
        throw error;
      } finally {
        set({ permissionPresetSyncing: false });
      }
    },

    handlePlanGateRequest: (payload: {
      planId: string;
      toolCallId: string;
      toolName: string;
      summary: string;
      timeoutSeconds: number;
      arguments?: Record<string, unknown>;
    }): void => {
      set(blockingInteractionPatch({
        kind: 'plan_gate',
        planId: payload.planId,
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        summary: payload.summary,
        timeoutSeconds: payload.timeoutSeconds,
        arguments: payload.arguments,
      }));
    },

    clearPlanGate: (): void => {
      const pending = getState().pendingBlockingInteraction;
      if (pending?.kind === 'plan_gate') {
        set(blockingInteractionPatch(null));
      }
    },

    setAuthorityAskBlockedHint: (show: boolean): void => {
      set({ authorityAskBlockedHint: show });
    },

    setGoal: (goal: GoalRecord | null): void => {
      set({ goal });
    },

    fetchGoal: async (): Promise<void> => {
      const sessionId = getState().sessionId;
      if (!sessionId) return;
      try {
        const goal = await invoke<GoalRecord | null>('chat_v2_goal_get', { sessionId });
        set({ goal: goal ?? null });
      } catch (error) {
        console.warn('[ChatStore] fetchGoal failed:', getErrorMessage(error));
      }
    },

    pauseGoal: async (): Promise<void> => {
      const sessionId = getState().sessionId;
      if (!sessionId) return;
      const goal = await invoke<GoalRecord | null>('chat_v2_goal_pause', { sessionId });
      set({ goal: goal ?? null });
    },

    resumeGoal: async (): Promise<void> => {
      const sessionId = getState().sessionId;
      if (!sessionId) return;
      const goal = await invoke<GoalRecord | null>('chat_v2_goal_resume', { sessionId });
      set({ goal: goal ?? null });
    },

    editGoal: async (objective: string, tokenBudget?: number): Promise<void> => {
      const sessionId = getState().sessionId;
      if (!sessionId) return;
      const goal = await invoke<GoalRecord | null>('chat_v2_goal_edit', {
        sessionId,
        objective,
        ...(typeof tokenBudget === 'number' ? { tokenBudget } : {}),
      });
      set({ goal: goal ?? null });
    },

    clearGoal: async (): Promise<void> => {
      const sessionId = getState().sessionId;
      if (!sessionId) return;
      await invoke('chat_v2_goal_clear', { sessionId });
      set({ goal: null });
    },

    setSaveCallback: (callback: (() => Promise<void>) | null): void => {
      set({ _saveCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] Save callback', callback ? 'set' : 'cleared');
    },

    setRetryCallback: (
      callback: ((messageId: string, modelOverride?: string) => Promise<RetryMessageResult>) | null,
    ): void => {
      set({ _retryCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] Retry callback', callback ? 'set' : 'cleared');
    },

    setDeleteCallback: (callback: ((messageId: string) => Promise<void>) | null): void => {
      set({ _deleteCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] Delete callback', callback ? 'set' : 'cleared');
    },

    setEditAndResendCallback: (
      callback: ((messageId: string, newContent: string, newContextRefs?: ContextRef[]) => Promise<EditMessageResult>) | null,
    ): void => {
      set({ _editAndResendCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] EditAndResend callback', callback ? 'set' : 'cleared');
    },

    setSendCallback: (
      callback: ((
        content: string,
        attachments: AttachmentMeta[] | undefined,
        userMessageId: string,
        assistantMessageId: string,
      ) => Promise<void>) | null,
    ): void => {
      set({ _sendCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] Send callback', callback ? 'set' : 'cleared');
    },

    setWakeSessionCallback: (
      callback: ((content: string, assistantMessageId: string) => Promise<void>) | null,
    ): void => {
      set({ _wakeSessionCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] WakeSession callback', callback ? 'set' : 'cleared');
    },

    setDeliverInboxCallback: (callback: DeliverInboxCallback | null): void => {
      set({ _deliverInboxCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] DeliverInbox callback', callback ? 'set' : 'cleared');
    },

    setAbortCallback: (callback: (() => Promise<void>) | null): void => {
      set({ _abortCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] Abort callback', callback ? 'set' : 'cleared');
    },

    setContinueMessageCallback: (
      callback: ((messageId: string, variantId?: string) => Promise<void>) | null,
    ): void => {
      set({ _continueMessageCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] ContinueMessage callback', callback ? 'set' : 'cleared');
    },

    continueMessage: async (messageId: string, variantId?: string): Promise<void> => {
      if (isStoreSubagentSession(getState())) {
        console.warn('[ChatStore] continueMessage blocked for read-only subagent session:', messageId);
        return;
      }
      if (getState().pendingBlockingInteraction?.kind === 'tool_limit') {
        set(blockingInteractionPatch(null));
      }

      interface StoppedMarkersRollback {
        targetId: string;
        hadStoppedByUser: boolean;
        previousStoppedByUser: boolean | undefined;
        variantStatuses: Map<string, 'cancelled' | 'interrupted'>;
        abortedBlockIds: string[];
      }

      const clearStoppedMarkers = (targetId: string, targetVariantId?: string): StoppedMarkersRollback | null => {
        const currentState = getState();
        const targetMsg = currentState.messageMap?.get?.(targetId);
        if (!targetMsg) return null;

        const hadStoppedByUser = Boolean(targetMsg._meta && 'stoppedByUser' in targetMsg._meta);
        const previousStoppedByUser = targetMsg._meta?.stoppedByUser;
        const variantStatuses = new Map<string, 'cancelled' | 'interrupted'>();
        const abortedBlockIds: string[] = [];

        const nextMessages = new Map(currentState.messageMap);
        const nextMeta = targetMsg._meta ? { ...targetMsg._meta } : undefined;
        if (nextMeta) {
          delete nextMeta.stoppedByUser;
        }
        const nextVariants = targetMsg.variants?.map((variant) => {
          const matchesTarget =
            !targetVariantId || variant.id === targetVariantId || variant.id === targetMsg.activeVariantId;
          if (matchesTarget && (variant.status === 'cancelled' || variant.status === 'interrupted')) {
            variantStatuses.set(variant.id, variant.status);
            return { ...variant, status: 'success' as const };
          }
          return variant;
        });
        nextMessages.set(targetId, {
          ...targetMsg,
          _meta: nextMeta,
          ...(nextVariants ? { variants: nextVariants } : {}),
        });

        const nextBlocks = currentState.blocks ? new Map(currentState.blocks) : undefined;
        if (nextBlocks) {
          for (const blockId of targetMsg.blockIds ?? []) {
            const block = nextBlocks.get(blockId);
            if (block && block.aborted) {
              abortedBlockIds.push(blockId);
              nextBlocks.set(blockId, { ...block, aborted: false });
            }
          }
        }

        set({
          messageMap: nextMessages,
          ...(nextBlocks ? { blocks: nextBlocks } : {}),
        });

        if (!hadStoppedByUser && variantStatuses.size === 0 && abortedBlockIds.length === 0) {
          return null;
        }
        return {
          targetId,
          hadStoppedByUser,
          previousStoppedByUser,
          variantStatuses,
          abortedBlockIds,
        };
      };

      const restoreStoppedMarkers = (rollback: StoppedMarkersRollback | null) => {
        if (!rollback) return;
        const latestState = getState();
        const latestMsg = latestState.messageMap?.get?.(rollback.targetId);
        let messagesChanged = false;
        let blocksChanged = false;

        const nextMessages = latestState.messageMap ? new Map(latestState.messageMap) : undefined;
        if (latestMsg && nextMessages) {
          const nextMeta = rollback.hadStoppedByUser
            ? { ...(latestMsg._meta ?? {}), stoppedByUser: rollback.previousStoppedByUser }
            : latestMsg._meta;
          let variantsChanged = false;
          const nextVariants = latestMsg.variants?.map((variant) => {
            const prevStatus = rollback.variantStatuses.get(variant.id);
            if (prevStatus && variant.status === 'success') {
              variantsChanged = true;
              return { ...variant, status: prevStatus };
            }
            return variant;
          });
          if (rollback.hadStoppedByUser || variantsChanged) {
            nextMessages.set(rollback.targetId, {
              ...latestMsg,
              _meta: nextMeta,
              ...(nextVariants ? { variants: nextVariants } : {}),
            });
            messagesChanged = true;
          }
        }

        const nextBlocks = latestState.blocks ? new Map(latestState.blocks) : undefined;
        if (nextBlocks && rollback.abortedBlockIds.length > 0) {
          for (const blockId of rollback.abortedBlockIds) {
            const block = nextBlocks.get(blockId);
            if (block && !block.aborted) {
              nextBlocks.set(blockId, { ...block, aborted: true });
              blocksChanged = true;
            }
          }
        }

        if (messagesChanged || blocksChanged) {
          set({
            ...(messagesChanged && nextMessages ? { messageMap: nextMessages } : {}),
            ...(blocksChanged && nextBlocks ? { blocks: nextBlocks } : {}),
          });
        }
      };

      const resolveInheritedSourceBundle = async (targetId: string) => {
        const currentState = getState();
        const origMsg = currentState.messageMap?.get?.(targetId);
        if (!origMsg) return null;
        const existingInherited = origMsg._meta?.inheritedSourceBundle as { total?: number } | undefined;
        try {
          const { extractSourcesFromMessageBlocks, extractSourcesFromSharedContext } = await import(
            '../../../components/panels/sourceAdapter'
          );
          const origBlocks = (origMsg.blockIds ?? [])
            .map((id) => currentState.blocks?.get?.(id))
            .filter((block): block is NonNullable<typeof block> => Boolean(block));
          const fromBlocks = extractSourcesFromMessageBlocks(origBlocks);
          if (fromBlocks && fromBlocks.total > 0) return fromBlocks;
          if (origMsg.sharedContext) {
            const fromShared = extractSourcesFromSharedContext(origMsg.sharedContext);
            if (fromShared && fromShared.total > 0) return fromShared;
          }
        } catch {
          // ignore dynamic import errors in isolated unit tests
        }
        return existingInherited && (existingInherited.total ?? 0) > 0 ? existingInherited : null;
      };

      const stoppedRollback = clearStoppedMarkers(messageId, variantId);

      const { inputValue: preservedDraft, inputValueDirty: preservedDraftDirty } = getState();
      const continueCallback = (getState() as ChatStoreState & ChatStore & {
        _continueMessageCallback?: ((messageId: string, variantId?: string) => Promise<void>) | null;
      })._continueMessageCallback;

      if (continueCallback) {
        try {
          await continueCallback(messageId, variantId);
          console.log('[ChatStore] continueMessage succeeded (same-message continue):', messageId);
          return;
        } catch (error) {
          const errorMsg = getErrorMessage(error);
          const isStreamConflict = errorMsg.includes('register stream') ||
            errorMsg.includes('already') ||
            getState().sessionStatus === 'streaming';
          const isTodoFallback = errorMsg.includes('No incomplete TODO list found');
          if (isStreamConflict || !isTodoFallback) {
            restoreStoppedMarkers(stoppedRollback);
            console.warn(
              '[ChatStore] continueMessage failed, NOT falling back to sendMessage:',
              errorMsg,
            );
            throw error;
          }
          console.debug(
            '[ChatStore] continueMessage callback returned TODO fallback, falling back to sendMessage:',
            errorMsg,
          );
        }
      }

      const inheritedSourceBundle = await resolveInheritedSourceBundle(messageId);
      const origSharedContext = getState().messageMap?.get?.(messageId)?.sharedContext;
      const existingMessageIds = new Set(getState().messageOrder ?? []);
      try {
        await getState().sendMessage(i18n.t('chatV2:store.continueMessage'));
        if (inheritedSourceBundle || origSharedContext) {
          const afterState = getState();
          const streamingId = afterState.currentStreamingMessageId;
          const newAssistantId =
            (streamingId && streamingId !== messageId && !existingMessageIds.has(streamingId) ? streamingId : null)
            ?? [...(afterState.messageOrder ?? [])]
              .reverse()
              .find((id) => {
                if (id === messageId || existingMessageIds.has(id)) return false;
                return afterState.messageMap?.get?.(id)?.role === 'assistant';
              })
            ?? null;

          if (newAssistantId && afterState.messageMap?.has?.(newAssistantId)) {
            const targetAssistant = afterState.messageMap.get(newAssistantId)!;
            const nextMessages = new Map(afterState.messageMap);
            nextMessages.set(newAssistantId, {
              ...targetAssistant,
              ...(origSharedContext && !targetAssistant.sharedContext ? { sharedContext: origSharedContext } : {}),
              _meta: {
                ...targetAssistant._meta,
                ...(inheritedSourceBundle ? { inheritedSourceBundle } : {}),
              },
            });
            set({ messageMap: nextMessages });
          }
        }
      } catch (error) {
        restoreStoppedMarkers(stoppedRollback);
        throw error;
      } finally {
        if (preservedDraft !== '' && getState().inputValue === '') {
          set({ inputValue: preservedDraft, inputValueDirty: preservedDraftDirty });
        }
      }
    },

    setBranchSessionCallback: (
      callback: ((upToMessageId: string) => Promise<BranchSessionResult>) | null,
    ): void => {
      set({ _branchSessionCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] BranchSession callback', callback ? 'set' : 'cleared');
    },

    branchSession: async (upToMessageId: string): Promise<BranchSessionResult> => {
      const state = getState() as ChatStoreState & ChatStore;
      const branchCallback = state._branchSessionCallback;

      if (branchCallback) {
        const newSession = await branchCallback(upToMessageId);
        console.log('[ChatStore] branchSession completed via callback:', newSession.id);
        return newSession;
      }

      const sessionId = state.sessionId;
      if (!sessionId) {
        throw new Error('[ChatStore] branchSession: no sessionId');
      }
      const newSession = await invoke<BranchSessionResult>('chat_v2_branch_session', {
        sourceSessionId: sessionId,
        upToMessageId,
      });
      console.log('[ChatStore] branchSession completed via direct invoke:', newSession.id);
      return newSession;
    },

    setLoadCallback: (callback: (() => Promise<void>) | null): void => {
      set({ _loadCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] Load callback', callback ? 'set' : 'cleared');
    },

    setUpdateBlockContentCallback: (
      callback: ((blockId: string, content: string) => Promise<void>) | null,
    ): void => {
      set({ _updateBlockContentCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] UpdateBlockContent callback', callback ? 'set' : 'cleared');
    },

    setUpdateSessionSettingsCallback: (
      callback: ((settings: { title?: string }) => Promise<void>) | null,
    ): void => {
      set({ _updateSessionSettingsCallback: callback } as Partial<ChatStoreState>);
      console.log('[ChatStore] UpdateSessionSettings callback', callback ? 'set' : 'cleared');
    },
  };
}

/** tool_loop.rs:2583–2768 — C11 side effects shared by idle and tool checkpoints. */
import type { Context } from '@deepseek-ai/cordis';
import { WorkspaceInjector } from '../../agent-workspace/portable.ts';
import type { WorkspaceCoordinator, WorkspaceMessage } from '../../agent-workspace/api.ts';
import { streamingRetry, type ChatV2Emitter, type ChatSessionService } from '../../chat/api.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import type { PersistenceBlock } from './persistence-port.ts';
import type { PipelineContext } from './pipeline-context.ts';
import { ChatV2StreamingAdapter } from './llm-adapter.ts';
import { workspaceScreenshotsForModel } from './screenshot-output.ts';
import { checkRetryToolTarget } from './incremental-persistence.ts';

type Log = Pick<Context['logger'], 'info' | 'warn' | 'debug'>;
type Store = Pick<ChatSessionService, 'createBlockWithConn' | 'getMessageWithConn'
  | 'createMessageWithConn' | 'appendBlockIdToMessageWithConn' | 'listBlockPositionsWithConn'>;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export class WorkspaceInjectionRuntime {
  readonly injector: WorkspaceInjector;
  private readonly connection: () => DatabaseHandle;
  private readonly store: Store;
  private readonly log: Log;

  constructor(coordinator: WorkspaceCoordinator, connection: () => DatabaseHandle, store: Store, log: Log) {
    this.injector = new WorkspaceInjector(coordinator);
    this.connection = connection;
    this.store = store;
    this.log = log;
  }

  apply(ctx: PipelineContext, emitter: ChatV2Emitter, workspaceId: string,
    messages: readonly WorkspaceMessage[], roundId: string | null): void {
    const formatted = WorkspaceInjector.formatInjectedMessages(messages);
    const injected = ctx.injectWorkspaceMessages(workspaceScreenshotsForModel(formatted), this.log);
    const lastToolCallId = ctx.toolResults.at(-1)?.toolCallId;
    const afterToolCallId = injected
      ? (ctx.tailWorkspaceInjections.at(-1)?.afterToolCallId ?? null)
      : (lastToolCallId != null && lastToolCallId !== '' ? lastToolCallId : null);
    const blockId = ChatV2StreamingAdapter.generateBlockId();
    const now = Date.now();
    const meta = { workspace_id: workspaceId, message_count: messages.length,
      senders: [...new Set(messages.map(message => message.senderSessionId))],
      message_types: messages.map(message => message.messageType), injected_at: toRfc3339(),
      afterToolCallId };
    const block: PersistenceBlock = { id: blockId, messageId: ctx.assistantMessageId, type: 'workspace_injection',
      status: 'success', content: formatted, toolOutput: meta, startedAt: now, endedAt: now,
      firstChunkAt: now, blockIndex: 0 };
    block.blockIndex = ctx.addInterleavedBlock(block);
    try {
      this.connection().transaction(tx => {
        // A partial pre-save looks like a conflicting edit at final save.
        // Roll back both writes and let the interleaved buffer recover it.
        checkRetryToolTarget(tx, ctx, this.store);
        const message = this.store.getMessageWithConn(tx, ctx.assistantMessageId);
        if (message === null) {
          // An idle injection can precede the first assistant checkpoint.
          // Preserve its placeholder contract until final save supplies the block.
          this.store.createMessageWithConn(tx, { id: ctx.assistantMessageId, sessionId: ctx.sessionId,
            role: 'assistant', blockIds: [blockId], timestamp: Date.now() });
        } else {
          this.store.createBlockWithConn(tx, block);
          this.store.appendBlockIdToMessageWithConn(tx, ctx.assistantMessageId, blockId);
          streamingRetry.checkWorkspaceInjection(tx, ctx.sessionId, ctx.assistantMessageId, blockId);
        }
      }, { behavior: 'immediate' });
    } catch (error) {
      this.log.warn(`[ChatV2::pipeline] Workspace injection pre-save failed: msg=${ctx.assistantMessageId}, block=${blockId}, err=${messageOf(error)}`);
    }
    emitter.emitStartWithMeta('workspace_injection', ctx.assistantMessageId, blockId,
      { workspaceId, messageCount: messages.length }, null, ctx.options.skillStateVersion, roundId);
    emitter.emitChunkWithMeta('workspace_injection', blockId, formatted, null, ctx.options.skillStateVersion, roundId);
    emitter.emitEndWithMeta('workspace_injection', blockId, { result: meta }, null, ctx.options.skillStateVersion, roundId);
    this.log.info(`[ChatV2::pipeline] Created workspace_injection block: id=${blockId}, message_id=${ctx.assistantMessageId}, messages=${messages.length}`);
  }
}

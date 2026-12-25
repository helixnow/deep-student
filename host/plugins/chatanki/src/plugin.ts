import { Service, type Context } from '@deepseek-ai/cordis';
import { definePlugin, SlotOccupied, type Disposer } from '../../../kernel/api.ts';
import type { HostPlugin, PluginPlatform } from '../../../kernel/core.ts';
import {
  adaptAnkiPreferenceMemory,
  adaptChatSessionBlocks,
  adaptSettingsStore,
  type AnkiService,
  type SettingsStoreLike,
} from '../../anki/api.ts';
import type { ChatSessionService, ChatV2EventEmitter, ExecutionContext } from '../../chat/api.ts';
import type { LLMManager, LlmAnkiRouting, LlmRawPrompt } from '../../llm/api.ts';
import type { ReviewService } from '../../review/api.ts';
import type { VfsDatabase } from '../../vfs/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type {
  ChatAnkiAsyncNativeRegex, ChatAnkiConnectSync, ChatAnkiDocumentPipeline,
  ChatAnkiLibraryReviewService, ChatAnkiMessageLinks, ChatAnkiReviewStateService,
  ChatAnkiToolExecutor, ChatAnkiToolRegistration, ChatAnkiTools, SchedulerService,
  ToolCall, ToolExecutionContext, ToolResultInfo, TransformSandboxBackend,
} from '../api.ts';
import { agentJsonValue, agentToolResult } from './agent-json.ts';
import { reapStaleRunningAnkiBlocks } from './block-reap.ts';
import { createChatAnkiExecutors, rosterChatAnkiExecutors } from './executors.ts';
import { ChatAnkiPipelineRegistry } from './pipeline-registry.ts';
import {
  createChatAnkiRefResolver, resolveTargetContextRefs,
  type ChatAnkiSessionHistorySource, type ChatAnkiSessionMessageSource,
} from './ref-resolver.ts';
import { createChatAnkiRoutePlanner } from './route-planner.ts';
import { createChatAnkiRunInputSources, type ChatAnkiRunInputHost } from './run-input-sources.ts';
import { generationPipelineOf } from './run-pipeline.ts';
import type { ChatAnkiRunInputSources } from './run-vfs-input.ts';
import { unavailableTransformFs, type TransformFsPort } from './transform-script-fs.ts';

const ANKI_CONNECT_SYNC_METHODS = [
  'checkAnkiConnectAvailability',
  'createDeckIfNotExists',
  'templateModelName',
  'readSyncOptions',
  'addNotesToAnkiDetailed',
  'writeAnkiExportReceipts',
] as const;

const CHAT_BLOCK_METHODS = [
  'getMessage',
  'getSessionMessages',
  'getMessageBlocks',
  'getBlock',
  'createBlock',
  'updateBlock',
] as const;

const F4_SETTINGS_METHODS = ['get', 'save'] as const;
const LEGACY_SETTINGS_METHODS = ['getSetting', 'saveSetting'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function hasMethods<T extends object, K extends keyof T>(
  target: Partial<T> | undefined,
  keys: readonly K[],
): target is Partial<T> & Pick<T, K> {
  if (!isRecord(target)) return false;
  return keys.every((key) => typeof target[key] === 'function');
}

function pickBoundMethods<T extends object, K extends keyof T>(
  target: Partial<T> | undefined,
  keys: readonly K[],
): Pick<T, K> | null {
  if (!hasMethods(target, keys)) return null;
  const bound: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    const fn = target[key] as (...args: never[]) => unknown;
    bound[key] = fn.bind(target) as T[K];
  }
  return bound as Pick<T, K>;
}

function publishedDocumentPipeline(anki: Partial<AnkiService> | undefined): ChatAnkiDocumentPipeline | null {
  const pipeline = anki?.pipeline;
  return isRecord(pipeline) ? pipeline : null;
}

/** L04 rows behind `upsert_block_allow_orphan`'s message side (`chatanki_executor.rs:14592–14727`). */
function adaptMessageLinks(session: Partial<ChatSessionService>): ChatAnkiMessageLinks | null {
  const { database, createMessage, getMessageBlocksWithConn, appendBlockIdToMessageWithConn, getMessage } = session;
  if (
    database === undefined
    || typeof getMessage !== 'function'
    || typeof createMessage !== 'function'
    || typeof getMessageBlocksWithConn !== 'function'
    || typeof appendBlockIdToMessageWithConn !== 'function'
  ) {
    return null;
  }
  return {
    blockIndex: (messageId, blockId) =>
      getMessageBlocksWithConn.call(session, database.getConn(), messageId)
        .find((block) => block.id === blockId)?.blockIndex ?? null,
    ensurePlaceholderMessage: (messageId, fallbackSessionId, timestampMs) => {
      if (getMessage.call(session, messageId) !== null) return;
      createMessage.call(session, {
        id: messageId, sessionId: fallbackSessionId, role: 'assistant', blockIds: [], timestamp: timestampMs,
      });
    },
    appendBlockId: (messageId, blockId) => {
      appendBlockIdToMessageWithConn.call(session, database.getConn(), messageId, blockId);
    },
  };
}

/**
 * Adapts published Cordis services to the chatanki boundary. Shared host
 * services (`chatSession`, `settings`, `review`, `llm`, `vfsDatabase`, `vfsRepo`)
 * are consumed directly via canonical typed helpers rather than double-wrapped
 * through `anki`; optional capabilities are resolved per invocation so minimal
 * or mobile hosts fail closed only in tools that need them.
 */
class ChatAnkiToolsService extends Service implements ChatAnkiTools {
  readonly executors: readonly ChatAnkiToolExecutor[];
  /** Background card pipelines alive in this Host; run/start register here before persisting their block. */
  readonly pipelines = new ChatAnkiPipelineRegistry();
  private readonly background = new Set<Promise<void>>();
  private readonly transformFsPort: TransformFsPort;

  constructor(ctx: Context, transformFsPort: TransformFsPort) {
    super(ctx, 'chatankiTools');
    this.transformFsPort = transformFsPort;
    this.executors = createChatAnkiExecutors({
      libraryCardRead: () => hasMethods<AnkiService, 'getAnkiAgentLibraryCard'>(
        this.service<Partial<AnkiService>>('anki'), ['getAnkiAgentLibraryCard'],
      ),
      documentPipeline: () => publishedDocumentPipeline(this.service<Partial<AnkiService>>('anki')) !== null,
      ankiConnectSync: () => hasMethods<AnkiService, typeof ANKI_CONNECT_SYNC_METHODS[number]>(
        this.service<Partial<AnkiService>>('anki'), ANKI_CONNECT_SYNC_METHODS,
      ),
      generationPipeline: () => generationPipelineOf(this.service<Partial<AnkiService>>('anki')?.pipeline) !== null,
      runInput: () => this.runInputSources() !== null,
    });
  }

  /** Rust `tokio::spawn` of the generation pipeline; the plugin keeps the promise until it settles. */
  spawnBackground(task: () => Promise<void>): void {
    const running: Promise<void> = task().finally(() => { this.background.delete(running); });
    this.background.add(running);
  }

  /** Resolves once every background pipeline spawned so far has finished. */
  async backgroundSettled(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  canHandle(name: string): boolean {
    return this.executors.some((executor) => executor.canHandle(name));
  }

  async execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResultInfo> {
    const executor = this.executors.find((candidate) => candidate.canHandle(call.name));
    if (!executor) throw new Error(`Unsupported ChatAnki tool: ${call.name}`);
    return executor.execute(call, this.hydrate(context));
  }

  /**
   * L07 `agentTools` registration for one provider instance. The caller owns the
   * returned disposer and binds it to that provider's inject scope.
   */
  registerWith(agentTools: unknown): { dispose(): void } | null {
    const candidate = isRecord(agentTools) ? agentTools as Partial<ChatAnkiToolRegistration> : null;
    if (candidate === null || typeof candidate.registerToolExecutors !== 'function') {
      this.ctx.logger.warn(
        '[chatanki] agentTools is present but has no registerToolExecutors();'
        + ' executors remain reachable through ctx.chatankiTools',
      );
      return null;
    }
    const registration = candidate.registerToolExecutors(rosterChatAnkiExecutors(this.executors).map((executor) => ({
      name: () => executor.name(),
      canHandle: (toolName: string) => executor.canHandle(toolName),
      sensitivityLevel: (toolName: string) => executor.sensitivityLevel(toolName),
      sensitivityLevelForCall: executor.sensitivityLevelForCall === undefined ? undefined
        : (toolName: string, args: unknown) => executor.sensitivityLevelForCall!(toolName, args),
      hasDynamicSensitivity: executor.hasDynamicSensitivity === undefined ? undefined
        : (toolName: string) => executor.hasDynamicSensitivity!(toolName),
      concurrencyClass: (toolName: string) => executor.concurrencyClass(toolName),
      execute: async (call: unknown, context: unknown) =>
        agentToolResult(await executor.execute(call as ToolCall, this.hydrate(this.adaptContext(context)))),
    })));
    return registration !== undefined && typeof registration.dispose === 'function' ? registration : null;
  }

  /**
   * L04 `ExecutionContext` uses the Rust snake_case vocabulary; direct
   * `ctx.chatankiTools.execute` callers pass this lane's camelCase boundary.
   */
  private adaptContext(context: unknown): ToolExecutionContext {
    if (!isRecord(context)) throw new Error('chatanki executor requires an execution context');
    if (typeof context.sessionId === 'string' && typeof context.emitToolCallStart === 'function') {
      return context as unknown as ToolExecutionContext;
    }
    const exec = context as Partial<ExecutionContext>;
    const emitter = isRecord(exec.emitter)
      ? exec.emitter as Partial<ChatV2EventEmitter> & {
        emitToolCallStart?: (name: string, args: unknown, callId: string | null) => void;
        emitToolCallEnd?: (payload: unknown) => void;
      }
      : null;
    const variantId = typeof exec.variant_id === 'string' ? exec.variant_id : null;
    const sessionId = typeof exec.session_id === 'string' ? exec.session_id : '';
    const messageId = typeof exec.message_id === 'string' ? exec.message_id : '';
    const blockId = typeof exec.block_id === 'string' ? exec.block_id : '';
    const emitError = typeof emitter?.emitError === 'function' ? emitter.emitError.bind(emitter) : null;
    const emitChunk = typeof emitter?.emitChunk === 'function' ? emitter.emitChunk.bind(emitter) : null;
    const emitStart = typeof emitter?.emitStart === 'function' ? emitter.emitStart.bind(emitter) : null;
    const emitEnd = typeof emitter?.emitEnd === 'function' ? emitter.emitEnd.bind(emitter) : null;

    return {
      sessionId,
      messageId,
      blockId,
      runId: typeof exec.runId === 'function' ? exec.runId() : null,
      isCancelled: typeof exec.isCancelled === 'function' ? () => exec.isCancelled!() : null,
      emitToolCallStart: (name, args, callId) => {
        if (typeof exec.emitToolCallStart === 'function') exec.emitToolCallStart(name, args, callId);
        else emitter?.emitToolCallStart?.(name, args, callId);
      },
      emitToolCallEnd: (rawPayload) => {
        const payload = agentJsonValue(rawPayload);
        if (typeof exec.emitToolCallEnd === 'function') exec.emitToolCallEnd(payload);
        else emitter?.emitToolCallEnd?.(payload);
      },
      emitToolCallError: (error) => {
        if (typeof exec.emitToolCallError === 'function') exec.emitToolCallError(error);
        else emitError?.('tool_call', blockId, error, variantId);
      },
      emitBareToolCallError: emitError === null ? null : (error) => emitError('tool_call', blockId, error, null),
      // `emit_anki_cards_error` / `emit_anki_cards_chunk` (chatanki_executor.rs:14212–14309) pass variant `None`.
      emitBlockError: (id, error) => { emitError?.('anki_cards', id, error, null); },
      emitChunk: (id, update) => { emitChunk?.('anki_cards', id, JSON.stringify(update), null); },
      emitBlockStart: (id, payload) => { emitStart?.('anki_cards', messageId, id, payload, null); },
      emitBlockEnd: (id, result) => { emitEnd?.('anki_cards', id, result, null); },
      saveToolBlock: (result) => {
        if (typeof exec.saveToolBlock === 'function') {
          exec.saveToolBlock(agentToolResult(result) as Parameters<ExecutionContext['saveToolBlock']>[0]);
        }
      },
      warn: (message) => { this.ctx.logger.warn(message); },
      info: (message) => { this.ctx.logger.info(message); },
    };
  }

  private hydrate(context: ToolExecutionContext): ToolExecutionContext {
    const hydrated: ToolExecutionContext = { ...context };
    const anki = this.service<Partial<AnkiService>>('anki');
    const review = this.service<Partial<ReviewService>>('review');
    const llm = this.service<LLMManager>('llm');
    const rawPrompt = this.service<LlmRawPrompt>('llmRawPrompt');
    const ankiRouting = this.service<LlmAnkiRouting>('llmAnkiRouting');
    const chatSession = this.service<Partial<ChatSessionService>>('chatSession');
    const vfsDatabase = this.service<Pick<VfsDatabase, 'getConn'>>('vfsDatabase');
    const vfsRepo = this.service<VfsReposService>('vfsRepo');
    const backendEvents = this.service<{ emit(event: string, payload: unknown): void }>('backendEvents');
    const nativeRegex = this.service<ChatAnkiAsyncNativeRegex>('nativeRegex');
    const transformSandbox = this.service<TransformSandboxBackend>('agentTransformSandbox');
    const settings = this.service<SettingsStoreLike>('settings');
    const debug = (message: string): void => { this.ctx.logger.debug(message); };

    // Anki-owned domain surfaces
    hydrated.cards ??= anki?.cards ?? null;
    hydrated.documents ??= anki?.documents ?? null;
    hydrated.templates ??= anki?.templates ?? null;
    hydrated.apkgImporter ??= anki?.apkgImporter ?? null;
    // L16 publishes apkgVfs unconditionally; without the VFS database it is Rust's `ctx.vfs_db = None`.
    hydrated.apkgVfs ??= vfsDatabase === undefined ? null : anki?.apkgVfs ?? null;
    hydrated.libraryCardStore ??= anki ?? null;
    hydrated.libraryCards ??= pickBoundMethods<AnkiService, 'listAnkiAgentLibraryPage'>(anki, ['listAnkiAgentLibraryPage']);
    hydrated.templateLookup ??= pickBoundMethods<AnkiService, 'getCustomTemplateById'>(anki, ['getCustomTemplateById']);
    hydrated.exportSink ??= pickBoundMethods<AnkiService, 'saveJsonFile'>(anki, ['saveJsonFile']);
    hydrated.ankiConnect ??= pickBoundMethods<AnkiService, 'checkAnkiConnectAvailability'>(anki, ['checkAnkiConnectAvailability']);
    hydrated.ankiConnectSync ??= pickBoundMethods<AnkiService, typeof ANKI_CONNECT_SYNC_METHODS[number]>(
      anki, ANKI_CONNECT_SYNC_METHODS,
    ) as ChatAnkiConnectSync | null;
    hydrated.pipeline ??= publishedDocumentPipeline(anki);
    hydrated.generation ??= generationPipelineOf(anki?.pipeline);
    hydrated.preferenceMemory ??= anki?.preferenceMemory
      ?? (hasMethods<AnkiService, 'consolidatePreferenceObservation'>(anki, ['consolidatePreferenceObservation'])
        ? adaptAnkiPreferenceMemory(anki.consolidatePreferenceObservation.bind(anki))
        : null);
    hydrated.retrievePreferencePrompt ??= hasMethods<AnkiService, 'retrievePreferencePrompt'>(anki, ['retrievePreferencePrompt'])
      ? anki.retrievePreferencePrompt.bind(anki)
      : null;

    // Shared host services consumed directly (no double wrapping through anki)
    hydrated.chatBlocks ??= hasMethods<ChatSessionService, typeof CHAT_BLOCK_METHODS[number]>(
      chatSession, CHAT_BLOCK_METHODS,
    )
      ? adaptChatSessionBlocks(chatSession, debug)
      : anki?.chatBlocks ?? null;
    hydrated.settings ??= (
      hasMethods<SettingsStoreLike, typeof F4_SETTINGS_METHODS[number]>(settings, F4_SETTINGS_METHODS)
      || hasMethods<SettingsStoreLike, typeof LEGACY_SETTINGS_METHODS[number]>(settings, LEGACY_SETTINGS_METHODS)
    )
      ? adaptSettingsStore(settings)
      : anki?.settings ?? null;
    hydrated.messageLinks ??= chatSession !== undefined ? adaptMessageLinks(chatSession) : null;

    // Review (L15) surfaces
    hydrated.libraryReviews ??= (review as ChatAnkiLibraryReviewService | undefined) ?? null;
    hydrated.libraryReviewStates ??= pickBoundMethods<ReviewService, 'getReviewStatesForLibrary'>(
      review, ['getReviewStatesForLibrary'],
    );
    hydrated.reviewStats ??= pickBoundMethods<ReviewService, 'getStats'>(review, ['getStats']);
    hydrated.scheduler ??= hasMethods<ReviewService, 'getSchedulerConfig' | 'updateSchedulerConfig'>(
      review, ['getSchedulerConfig', 'updateSchedulerConfig'],
    )
      ? review as SchedulerService
      : null;
    hydrated.reviewStates ??= hasMethods<ReviewService, 'getReviewStatesForSession'>(
      review, ['getReviewStatesForSession'],
    )
      ? review as ChatAnkiReviewStateService
      : null;

    // LLM (L02), refs (L04+L11), native regex (F7), sandbox (L05), pipeline runtime
    if (hydrated.llmRawPrompt == null && rawPrompt !== undefined) {
      hydrated.llmRawPrompt = {
        callAnkiModel2RawPrompt: async (prompt) => {
          const output = await rawPrompt.callModel2RawPrompt(prompt, null, 'anki');
          return { assistantMessage: output.assistant_message };
        },
      };
    }
    if (hydrated.refs == null && chatSession !== undefined) {
      hydrated.refs = createChatAnkiRefResolver(
        chatSession as unknown as ChatAnkiSessionMessageSource,
        () => (typeof vfsDatabase?.getConn !== 'function' || vfsRepo === undefined
          ? null
          : { repos: vfsRepo, conn: () => vfsDatabase.getConn() }),
      );
    }
    if (hydrated.sessionResources == null && chatSession !== undefined) {
      const history = chatSession as unknown as ChatAnkiSessionHistorySource;
      hydrated.sessionResources = {
        resolveSessionUserRefs: (sessionId, resourceIds) => resolveTargetContextRefs(history, sessionId, resourceIds),
      };
    }
    if (hydrated.llmPlanner == null && rawPrompt !== undefined) {
      hydrated.llmPlanner = createChatAnkiRoutePlanner(
        ankiRouting ?? null, rawPrompt, (message) => { this.ctx.logger.warn(message); },
      );
    }

    hydrated.runInput ??= this.runInputSources();
    hydrated.pipelineGuards ??= this.pipelines;
    hydrated.spawnBackground ??= (task) => { this.spawnBackground(task); };
    hydrated.nativeRegexAsync ??= nativeRegex ?? null;
    hydrated.transformSandbox ??= transformSandbox ?? null;
    hydrated.transformFs ??= this.transformFsPort;
    // C6: keep distinction between absent LLM manager and missing routed-prompt seam visible to analyze.
    if (hydrated.llmManagerPresent === undefined) hydrated.llmManagerPresent = llm !== undefined;
    hydrated.isCancelled ??= null;
    hydrated.emitBlockError ??= null;
    hydrated.emitChunk ??= null;
    hydrated.emitBlockStart ??= null;
    hydrated.emitBlockEnd ??= null;
    hydrated.mediaFileName ??= null;
    hydrated.emitEvent ??= backendEvents === undefined ? null : (event, payload) => backendEvents.emit(event, payload);
    return hydrated;
  }

  private runInputSources(): ChatAnkiRunInputSources | null {
    const vfsDatabase = this.service<ChatAnkiRunInputHost['vfsDatabase']>('vfsDatabase');
    return createChatAnkiRunInputSources({
      chatSession: this.service<ChatAnkiRunInputHost['chatSession']>('chatSession'),
      rawPrompt: this.service<LlmRawPrompt>('llmRawPrompt'),
      routing: this.service<LlmAnkiRouting>('llmAnkiRouting'),
      vfsDatabase: typeof vfsDatabase?.getConnSafe === 'function' ? vfsDatabase : undefined,
      vfsRepo: this.service<VfsReposService>('vfsRepo'),
      vfsResolver: this.service<ChatAnkiRunInputHost['vfsResolver']>('agentVfsResolver'),
      docs: this.service<ChatAnkiRunInputHost['docs']>('docs'),
      warn: (message) => { this.ctx.logger.warn(message); },
    });
  }

  private service<T>(name: string): T | undefined {
    return this.ctx.get(name) as T | undefined;
  }
}

/** 平台差异部分：桌面入口注入 `node:fs` 实现，移动端入口不注入（变换脚本没有文件系统）。 */
export interface ChatAnkiPluginOptions {
  platforms?: readonly PluginPlatform[];
  /** `() => port` 在 apply 时求值并绑定到该插件实例；缺省使用无文件系统的端口。 */
  transformFs?: () => TransformFsPort;
}

/** 插件本体（可移植）：入口按平台在 `index.ts` / `mobile.ts` 之间选择。 */
export function createChatAnkiPlugin(options: ChatAnkiPluginOptions = {}): HostPlugin {
  return definePlugin({
    meta: {
      id: 'dstu.chatanki', lane: 'L24-chatanki', commands: [], provides: ['chatankiTools'],
      ...(options.platforms === undefined ? {} : { platforms: options.platforms }),
    },
    inject: ['settings', 'review', 'llm', 'anki'],
    apply(ctx) {
      const service = new ChatAnkiToolsService(ctx, options.transformFs?.() ?? unavailableTransformFs);
      // Unload cancels live pipelines through their non-destructive path (generated cards stay) (V09).
      ctx.effect(() => () => {
        service.pipelines.cancelAll('chatanki plugin unloaded', (message) => ctx.logger.warn(message));
      });
      // One registration per agentTools provider instance, withdrawn when either side leaves (V01-07).
      ctx.inject(['agentTools'], (child) => {
        const registration = service.registerWith(child.get('agentTools'));
        return () => registration?.dispose();
      });
      // chatanki_executor.rs:370–380 install_agent_hooks: delete-gate reaper + emergency cancel hook.
      ctx.inject(['chatSession'], (child) => {
        const session = child.get('chatSession') as Partial<ChatSessionService>;
        const disposers: Disposer[] = [];
        if (
          typeof session.registerStaleAnkiBlockReaper === 'function'
          && hasMethods<ChatSessionService, typeof CHAT_BLOCK_METHODS[number]>(session, CHAT_BLOCK_METHODS)
        ) {
          const blocks = adaptChatSessionBlocks(session, (message) => ctx.logger.debug(message));
          try {
            disposers.push(session.registerStaleAnkiBlockReaper({
              reapStaleRunningAnkiBlocks: (sessionId) =>
                reapStaleRunningAnkiBlocks(blocks, sessionId, (blockId) => service.pipelines.isActive(blockId)),
            }));
          } catch (error) {
            if (!(error instanceof SlotOccupied)) throw error;
          }
        }
        if (typeof session.registerEmergencyCancelHook === 'function') {
          disposers.push(session.registerEmergencyCancelHook({
            cancelForEmergencyStop: (reason) => service.pipelines.cancelAll(reason, (message) => ctx.logger.warn(message)),
          }));
        }
        return () => { for (const disposer of disposers) disposer.dispose(); };
      });
    },
  });
}

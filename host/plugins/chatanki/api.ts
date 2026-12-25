import type {
  AnkiDocumentGenerationRequest, AnkiGenerationOptions, CreateTemplateRequest, CustomAnkiTemplate,
  FieldExtractionRule, UpdateTemplateRequest,
} from '../../../contracts/ipc/generated/L16-anki.ts';
import type { AnkiCard, DocumentTask, TaskStatus } from '../../../contracts/ipc/generated/_shared.ts';
import type {
  FsrsDailyLimitsStatus, FsrsEnqueuedCard, FsrsEnqueueResult,
  FsrsSchedulerConfig, FsrsSchedulerConfigUpdate, FsrsStats,
} from '../../../contracts/ipc/generated/L15-review-analytics.ts';
import type { ContextRef } from '../../../contracts/ipc/generated/L04-chat-session.ts';
import type {
  VfsContextRefData, VfsResourceRef, VfsResourceType,
} from '../../../contracts/ipc/generated/L13-vfs-api.ts';
import type {
  NativeRegex, NativeRegexPattern, RegexCaptures, RegexGroup, RegexMatch,
} from '../../platform/native/api.ts';
import type { ToolCall, ToolConcurrency, ToolSensitivity } from '../chat/api.ts';
import type {
  FsrsAgentReviewMutationOutcome, FsrsAgentReviewStateSnapshot, ReviewService,
} from '../review/api.ts';
import type {
  AnkiAgentLibraryCardRecord, AnkiApkgImporter, AnkiApkgImportResult, AnkiApkgMediaReport,
  AnkiApkgMediaSkip, AnkiApkgReviewEnqueueReport, AnkiApkgVfs, AnkiCardRepository,
  AnkiCardVersionDelete, AnkiCardVersionUpdate, AnkiChatBlock, AnkiChatBlockStore,
  AnkiDocumentPipeline, AnkiDocumentTaskRepository, AnkiLibraryCard, AnkiPreferenceMemory,
  AnkiPreferenceObservation, AnkiResolvedApkgFile, AnkiRetemplateBatchResult,
  AnkiRetemplateCardUpdate, AnkiRetemplateMissingField, AnkiRetemplateTarget,
  AnkiRetemplateVersionConflict, AnkiService, AnkiSettingsStore, AnkiVfsFile,
  CardDeleteObservation, CardEditObservation, ConsolidateOutcome, PreferenceEntry,
  PreferenceKind, PreferenceStore, PreferenceTimestamp,
} from '../anki/api.ts';
import type { TransformFsPort } from './src/transform-script-fs.ts';

export type { AnkiCard, AnkiDocumentGenerationRequest, AnkiGenerationOptions, ContextRef, DocumentTask, TaskStatus };
export type { CreateTemplateRequest, CustomAnkiTemplate, FieldExtractionRule, UpdateTemplateRequest };
export type {
  FsrsDailyLimitsStatus, FsrsEnqueuedCard, FsrsEnqueueResult,
  FsrsSchedulerConfig, FsrsSchedulerConfigUpdate, FsrsStats,
};
export type { VfsContextRefData, VfsResourceRef, VfsResourceType };
export type { FsrsAgentReviewMutationOutcome, FsrsAgentReviewStateSnapshot };
export type { ToolCall, ToolConcurrency, ToolSensitivity };
export { ChatAnkiApkgError } from './src/errors.ts';
export type { ChatAnkiApkgErrorType } from './src/errors.ts';

// ---------------------------------------------------------------------------
// Single-Source-of-Truth re-exports from L16 `anki/api.ts`, L15 `review/api.ts`,
// and F7 `platform/native/api.ts` (preserving 100% of chatanki export names).
// ---------------------------------------------------------------------------

export type {
  AnkiCardVersionDelete,
  AnkiCardVersionUpdate,
  AnkiRetemplateBatchResult,
  AnkiRetemplateCardUpdate,
  AnkiRetemplateMissingField,
  AnkiRetemplateTarget,
  AnkiRetemplateVersionConflict,
  AnkiCardRepository as ChatAnkiCardRepository,
  AnkiDocumentTaskRepository as ChatAnkiDocumentTaskRepository,
  AnkiDocumentPipeline as ChatAnkiDocumentPipeline,
  AnkiSettingsStore as ChatAnkiSettingsStore,
  AnkiChatBlock as ChatAnkiChatBlock,
  AnkiChatBlockStore as ChatAnkiChatBlockStore,
  AnkiVfsFile as ChatAnkiVfsFile,
  AnkiResolvedApkgFile as ChatAnkiResolvedApkgFile,
  AnkiApkgVfs as ChatAnkiApkgVfs,
  AnkiApkgMediaSkip as ChatAnkiApkgMediaSkip,
  AnkiApkgMediaReport as ChatAnkiApkgMediaReport,
  AnkiApkgReviewEnqueueReport as ChatAnkiApkgReviewEnqueueReport,
  AnkiApkgImportResult as ChatAnkiApkgImportResult,
  AnkiLibraryCard as ChatAnkiLibraryCard,
  AnkiAgentLibraryCardRecord as ChatAnkiLibraryCardRecord,
  PreferenceKind as ChatAnkiPreferenceKind,
  PreferenceTimestamp as ChatAnkiPreferenceTimestamp,
  PreferenceEntry as ChatAnkiPreferenceEntry,
  PreferenceStore as ChatAnkiPreferenceStore,
  ConsolidateOutcome as ChatAnkiConsolidateOutcome,
  CardEditObservation as ChatAnkiCardEditObservation,
  CardDeleteObservation as ChatAnkiCardDeleteObservation,
  AnkiPreferenceObservation as ChatAnkiSessionObservation,
  AnkiPreferenceMemory as ChatAnkiPreferenceMemory,
};

export type ChatAnkiApkgImporter = Pick<AnkiApkgImporter, 'importBytes' | 'importPath'>;
export type ChatAnkiJsonExportSink = Pick<AnkiService, 'saveJsonFile'>;
export type ChatAnkiAnkiConnect = Pick<AnkiService, 'checkAnkiConnectAvailability'>;
export type ChatAnkiGenerationPipeline = Pick<
  AnkiDocumentPipeline,
  'startDocumentProcessingWithId' | 'cancelStreaming' | 'cancelDocumentProcessing' | 'updateTaskStatus'
>;
export type ChatAnkiConnectSync = Pick<
  AnkiService,
  | 'checkAnkiConnectAvailability' | 'createDeckIfNotExists' | 'templateModelName'
  | 'readSyncOptions' | 'addNotesToAnkiDetailed' | 'writeAnkiExportReceipts'
>;
export type ChatAnkiLibraryPageService = Pick<AnkiService, 'listAnkiAgentLibraryPage'>;
export type ChatAnkiLibraryCardStore = Partial<
  Pick<AnkiService, 'getAnkiAgentLibraryCard' | 'updateAnkiCardIfVersionForLibrary' | 'deleteAnkiCardForLibrary'>
>;

export type FsrsAgentLatestReviewSnapshot = NonNullable<FsrsAgentReviewStateSnapshot['latestReview']>;
export type ChatAnkiReviewStatsService = Pick<ReviewService, 'getStats'>;
export type ChatAnkiLibraryReviewStateService = Pick<ReviewService, 'getReviewStatesForLibrary'>;
export type ChatAnkiReviewStateService = Pick<ReviewService, 'getReviewStatesForSession'>
  & Partial<Pick<
    ReviewService,
    'enqueueCardsForSession' | 'getEnqueuedCards' | 'setSuspendedForSession' | 'undoLastReviewForSession'
  >>;
export type ChatAnkiLibraryReviewService = Partial<Pick<
  ReviewService,
  'enqueueCardsForLibrary' | 'getEnqueuedCards' | 'getReviewStatesForLibrary'
  | 'setSuspendedForLibrary' | 'undoLastReviewForLibrary'
>>;
export type SchedulerService = Pick<ReviewService, 'getSchedulerConfig' | 'updateSchedulerConfig'> & {
  getReviewStatistics?(days: number | null): { dailyLimits: FsrsDailyLimitsStatus };
};

export type {
  NativeRegexPattern as ChatAnkiAsyncRegexPattern,
  RegexMatch as ChatAnkiAsyncRegexMatch,
  RegexGroup as ChatAnkiAsyncRegexGroup,
  RegexCaptures as ChatAnkiAsyncRegexCaptures,
};
export type ChatAnkiProjectedReplacement = Awaited<ReturnType<NativeRegex['replaceAllProjected']>>;
export type ChatAnkiAsyncNativeRegex = Pick<
  NativeRegex,
  'compile' | 'findIter' | 'captures' | 'replace' | 'replaceAll' | 'replaceAllProjected'
>;

// ---------------------------------------------------------------------------
// ChatAnki-owned tool, sandbox, ref, and pipeline boundaries
// ---------------------------------------------------------------------------

export interface ToolResultInfo {
  toolCallId?: string;
  blockId?: string;
  toolName: string;
  input: unknown;
  output: unknown;
  success: boolean;
  error?: string;
  durationMs?: number;
  reasoningContent?: string;
  thoughtSignature?: string;
}

/** Legacy template repository test/fallback surface used by TemplateDesignerExecutor. */
export interface TemplateDatabase {
  getAllCustomTemplates(): CustomAnkiTemplate[];
  getCustomTemplateById(id: string): CustomAnkiTemplate | null;
  createCustomTemplate(request: CreateTemplateRequest): string;
  updateCustomTemplate(id: string, request: UpdateTemplateRequest): void;
  markTemplateUserModified(id: string): void;
  countAnkiCardsReferencingTemplate(id: string): number;
  softDeleteBuiltinTemplate(id: string): void;
  deleteCustomTemplate(id: string): void;
  setDefaultTemplate(id: string): void;
  importBuiltinTemplatesIfEmpty(): void;
  getSetting?(key: string): string | null;
  saveSetting?(key: string, value: string): void;
}

/** `ChatAnkiPipelineGuard::register` (`pipeline-registry.ts`). */
export interface ChatAnkiPipelineGuards {
  register(ankiBlockId: string, parentCancelled: (() => boolean) | null): {
    readonly ankiBlockId: string;
    isCancelled(): boolean;
    release(): void;
  };
}

/** `upsert_block_allow_orphan`'s message-side effects (`chatanki_executor.rs:14592–14727`). */
export interface ChatAnkiMessageLinks {
  blockIndex(messageId: string, blockId: string): number | null;
  ensurePlaceholderMessage(messageId: string, fallbackSessionId: string, timestampMs: number): void;
  appendBlockId(messageId: string, blockId: string): void;
}

/** Hard-sandbox boundary used by transform script mode (L05 `agentTransformSandbox`). */
export interface TransformSandboxPolicy {
  readableRoots: string[];
  writableRoots: string[];
  protectedReadRoots: string[];
  protectedWriteRoots: string[];
  restrictReadToRoots: boolean;
  allowNetwork: boolean;
}

export interface TransformSandboxEffects {
  backend: string;
  shellKind: string;
  outputEncoding: string;
  enforced: boolean;
  networkEnforced: boolean;
  processGroupIsolated: boolean;
  cpuTimeLimitSeconds: number | null;
  fileSizeLimitBytes: number | null;
  activeProcessLimit: number | null;
  readableRoots: number;
  writableRoots: number;
  protectedReadRoots: number;
  protectedWriteRoots: number;
}

export interface TransformSandboxSpawnRequest {
  command: string;
  cwd: string;
  policy: TransformSandboxPolicy;
  env: Record<string, string>;
  signal?: AbortSignal;
}

export interface TransformSandboxProcess {
  readonly pid: number;
  readonly stdout: AsyncIterable<Uint8Array> | null;
  readonly stderr: AsyncIterable<Uint8Array> | null;
  wait(): Promise<number | null>;
  terminateProcessGroup(): Promise<void>;
  cleanupFinishedProcessGroup(): Promise<void>;
  cleanupResources(): Promise<void>;
}

export interface TransformSandboxBackend {
  capability(): { available: true } | { available: false; reason: string }
    | Promise<{ available: true } | { available: false; reason: string }>;
  contract(): { backend: string; shellKind: string; outputEncoding: string };
  effectReport(policy: TransformSandboxPolicy): TransformSandboxEffects;
  spawn(request: TransformSandboxSpawnRequest): TransformSandboxProcess | Promise<TransformSandboxProcess>;
}

/** L04 context-ref lookup used by the APKG session-ownership preflight. */
export interface ChatAnkiSessionResourceLookup {
  resolveSessionUserRefs(sessionId: string, resourceIds: readonly string[]): ContextRef[] | null;
}

/** L15 errors surface the Rust AppError type (`NotFound` is the ownership answer). */
export class ChatAnkiReviewStateError extends Error {
  readonly type: 'NotFound' | 'Validation' | 'Database';

  constructor(type: 'NotFound' | 'Validation' | 'Database', message: string) {
    super(message);
    this.type = type;
    this.name = 'ChatAnkiReviewStateError';
  }
}

/** L04/L11 read-side adaptation used by chatanki_analyze. */
export interface ChatAnkiRefResolver {
  resolveSessionRefs(sessionId: string, ids: readonly string[]): ContextRef[];
  resolveVfsRef(id: string): ContextRef | null;
  refText(ref: VfsResourceRef, maxChars: number): string | null;
}

/** Synchronous Rust-regex boundary retained for pure unit tests. */
export interface ChatAnkiRegexMatch {
  start: number;
  end: number;
  text: string;
  captures: ReadonlyArray<string | null>;
  named: Readonly<Record<string, string | null>>;
}

export interface ChatAnkiCompiledRegex {
  execAll(text: string): ChatAnkiRegexMatch[];
}

export interface ChatAnkiNativeRegex {
  compile(pattern: string): ChatAnkiCompiledRegex;
}

/** L02 Planner slot boundary for `chatanki_analyze`/pipeline route planning. */
export interface ChatAnkiRoutePlanner {
  callAnkiRoutedRawPrompt(task: string, prompt: string): Promise<string>;
}

/** `call_vlm_extract` (`chatanki_executor.rs:9719`). */
export interface ChatAnkiVlmExtractor {
  callVlmExtract(task: string, prompt: string, images: readonly { mime: string; base64: string }[]): Promise<string>;
}

/** L02 `call_model2_raw_prompt(..., CallerType::Anki)` boundary used by `chatanki_retemplate` phase 2. */
export interface ChatAnkiRawPrompt {
  callAnkiModel2RawPrompt(prompt: string): Promise<{ assistantMessage: string }>;
}

/** L07 `agentTools.registerToolExecutors` (published by `agent-skills/api.ts`). */
export interface ChatAnkiToolRegistration {
  registerToolExecutors(executors: readonly ChatAnkiToolExecutor[]): { dispose(): void } | void;
}

/** ExecutionContext effects remain owned by the calling chat/agent plugin. */
export interface ToolExecutionContext {
  sessionId: string;
  messageId: string;
  blockId: string;
  mainDb?: TemplateDatabase | null;
  ankiDb?: TemplateDatabase | null;
  templates?: AnkiService['templates'] | null;
  templateLookup?: { getCustomTemplateById(id: string): CustomAnkiTemplate | null } | null;
  scheduler?: SchedulerService | null;
  reviewStats?: ChatAnkiReviewStatsService | null;
  ankiConnect?: ChatAnkiAnkiConnect | null;
  ankiConnectSync?: ChatAnkiConnectSync | null;
  pipeline?: AnkiDocumentPipeline | null;
  generation?: ChatAnkiGenerationPipeline | null;
  runInput?: import('./src/run-vfs-input.ts').ChatAnkiRunInputSources | null;
  pipelineGuards?: ChatAnkiPipelineGuards | null;
  spawnBackground?: ((task: () => Promise<void>) => void) | null;
  messageLinks?: ChatAnkiMessageLinks | null;
  retrievePreferencePrompt?: ((
    store: PreferenceStore, goal: string, templateNames: readonly string[], maxTokens: number,
  ) => string) | null;
  mediaFileName?: ((mediaId: string) => string | null) | null;
  emitBlockStart?: ((blockId: string, payload: unknown) => void) | null;
  emitBlockEnd?: ((blockId: string, result: unknown) => void) | null;
  cards?: AnkiCardRepository | null;
  documents?: AnkiDocumentTaskRepository | null;
  chatBlocks?: AnkiChatBlockStore | null;
  exportSink?: ChatAnkiJsonExportSink | null;
  hiddenOverLimitCount?: ((sessionId: string, documentId: string) => number) | null;
  refs?: ChatAnkiRefResolver | null;
  nativeRegex?: ChatAnkiNativeRegex | null;
  nativeRegexAsync?: ChatAnkiAsyncNativeRegex | null;
  llmPlanner?: ChatAnkiRoutePlanner | null;
  llmManagerPresent?: boolean;
  llmRawPrompt?: ChatAnkiRawPrompt | null;
  settings?: AnkiSettingsStore | null;
  preferenceMemory?: AnkiPreferenceMemory | null;
  reviewStates?: ChatAnkiReviewStateService | null;
  libraryCards?: ChatAnkiLibraryPageService | null;
  libraryReviewStates?: ChatAnkiLibraryReviewStateService | null;
  libraryReviews?: ChatAnkiLibraryReviewService | null;
  libraryCardStore?: ChatAnkiLibraryCardStore | null;
  apkgImporter?: ChatAnkiApkgImporter | null;
  apkgVfs?: AnkiApkgVfs | null;
  sessionResources?: ChatAnkiSessionResourceLookup | null;
  transformSandbox?: TransformSandboxBackend | null;
  /** Context-scoped filesystem port for transform scripts (falls back to module default when unset). */
  transformFs?: TransformFsPort | null;
  transformTempRoot?: string | null;
  runId?: string | null;
  emitChunk?: ((blockId: string, update: Record<string, unknown>) => void) | null;
  emitBlockError?: ((blockId: string, error: string) => void) | null;
  emitEvent?: ((event: string, payload: unknown) => void) | null;
  isCancelled?: (() => boolean) | null;
  emitToolCallStart(name: string, args: unknown, callId: string | null): void;
  emitToolCallEnd(payload: unknown): void;
  emitToolCallError(error: string): void;
  emitBareToolCallError?: ((error: string) => void) | null;
  saveToolBlock(result: ToolResultInfo): void;
  warn(message: string): void;
  info?(message: string): void;
}

export interface ChatAnkiToolExecutor {
  canHandle(toolName: string): boolean;
  sensitivityLevel(toolName: string): ToolSensitivity;
  sensitivityLevelForCall?(toolName: string, args: unknown): ToolSensitivity;
  hasDynamicSensitivity?(toolName: string): boolean;
  concurrencyClass(toolName: string): ToolConcurrency;
  name(): string;
  execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResultInfo>;
}

/** Cordis service for `chatankiTools`. Only implemented tools are advertised. */
export interface ChatAnkiTools {
  readonly executors: readonly ChatAnkiToolExecutor[];
  canHandle(toolName: string): boolean;
  execute(call: ToolCall, context: ToolExecutionContext): Promise<ToolResultInfo>;
}

export const chatankiToolsService = { name: 'chatankiTools', version: '1.0.0' } as const;

export { createChatAnkiExecutors } from './src/executors.ts';
export type { ChatAnkiExecutorCapabilities } from './src/executors.ts';

// ---------------------------------------------------------------------------
// Published pure-function API for L16 `anki_ai_native_integration` parity tests.
// ---------------------------------------------------------------------------

export {
  ExpectedVersionsMismatch,
  InvalidPatternError,
  TransformSelectionError,
  applyTransformOps,
  changedFieldNames,
  checkExpectedVersions,
  compileTransformOps,
  normalizeTransformArgs,
  parseTransformArgs,
  planTransformOps,
  selectTransformCards,
  transformFieldsAreValid,
  transformFieldsFromCard,
} from './src/transform.ts';
export type {
  CompiledTransformOp, NormalizedTransformOp, TransformCardPlan, TransformFields,
} from './src/transform.ts';

export {
  buildScriptInput,
  evaluateScriptOutput,
  resolveInterpreterInDirs,
  textHasValidClozeMarkup,
  transformSandboxPolicy,
} from './src/transform-script.ts';
export type { ScriptCardPlan } from './src/transform-script.ts';

export {
  buildAnalyzeOutput,
  parseRoutePlanResponse,
  resolveRouteDecision,
  routePlanIsConfident,
} from './src/routing.ts';
export type { ChatAnkiRoute, RouteDecision, RoutePlan } from './src/routing.ts';

export { parseChatAnkiRetemplateStrategy } from './src/executor-args.ts';
export type { ChatAnkiRetemplateStrategy } from './src/executor-args.ts';

declare module '@deepseek-ai/cordis' {
  interface Context {
    chatankiTools: ChatAnkiTools;
  }
}

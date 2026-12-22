/**
 * Chat V2 - 主入口
 *
 * 统一导出所有公共 API
 */

// ============================================================================
// 初始化（导入即注册所有插件）
// ============================================================================

export * from './init';

import { getAdapterErrorFlag } from './adapters/errors/adapterErrorChannel';
import { sessionManager, type ChatStoreApi } from './core/session';

// ============================================================================
// 核心类型
// ============================================================================

export type {
  // Block
  BlockType,
  BlockStatus,
  Block,
  Citation,
  CreateBlockParams,
  UpdateBlockParams,
  // Message
  MessageRole,
  Message,
  MessageMeta,
  ChatParamsSnapshot,
  MessageSources,
  SourceInfo,
  ToolResult,
  AnkiCardInfo,
  AttachmentMeta,
  CreateUserMessageParams,
  CreateAssistantMessageParams,
  // Store
  SessionStatus,
  ChatParams,
  PanelStates,
  ChatStore,
  SessionPersistData,
} from './core/types';

// ============================================================================
// 注册表
// ============================================================================

export {
  Registry,
  modeRegistry,
  blockRegistry,
  eventRegistry,
} from './registry';

export type {
  ModeConfig,
  ModePlugin,
  BlockComponentProps,
  OnAbortBehavior,
  BlockRendererPlugin,
  EventHandler,
} from './registry';

// ============================================================================
// 组件
// ============================================================================

export {
  ChatContainer,
  MessageList,
  MessageItem,
  BlockRenderer,
  InputBarV2,
  InputBarUI,
  useInputBarV2,
  TurnDiffReviewCard,
  TurnDiffLedger,
  computeUnifiedDiffSummary,
  ProjectKnowledgeDagDrawer,
  ProjectKnowledgeDagStore,
  ContextualMiniChat,
} from './components';

export { ChatRightPanelControls } from './components/ChatRightPanelControls';
export { StreamPreferencesProvider } from './components/renderers/StreamPreferencesContext';
export {
  ChatReadingResizeHandle,
  getChatSecondaryWidth,
  MIN_CHAT_SPLIT_WIDTH,
} from './pages/ChatReadingResizeHandle';

/** 按需加载 MarkdownRenderer（动态 import 保持启动闭包轻量） */
export function loadMarkdownRenderer() {
  return import('./components/renderers/MarkdownRenderer').then((mod) => mod.MarkdownRenderer);
}

export type {
  ChatContainerProps,
  MessageListProps,
  MessageItemProps,
  BlockRendererProps,
  InputBarV2Props,
  InputBarUIProps,
  UseInputBarV2Return,
  TurnFileDiffEntry,
  TurnDiffReviewCardProps,
  ProjectKnowledgeDagDrawerProps,
  ContextualMiniChatProps,
  MiniChatContextAnchor,
} from './components';

// ============================================================================
// Hooks
// ============================================================================

export {
  // 单会话 Store 选择器
  useMessage,
  useMessageOrder,
  useMessageBlocks,
  useBlock,
  useSessionStatus,
  useCanSend,
  useCanAbort,
  useInputValue,
  useAttachments,
  usePanelStates,
  useChatParams,
  useFeature,
  useModeState,
  useCurrentStreamingMessageId,
  useActiveBlockIds,
  useIsBlockActive,
  // 会话管理
  useChatSession,
  useChatSessionIfExists,
  useHasSession,
  // 组合 Hook（推荐）
  useConnectedSession,
  // 后端适配器 Hook
  useTauriAdapter,
  // 多会话监听
  useStreamingSessions,
  useSessionCount,
  useDestroySession,
  useDestroyAllSessions,
} from './hooks';

export type {
  UseConnectedSessionResult,
  UseTauriAdapterResult,
} from './hooks';

// ============================================================================
// Session 管理
// ============================================================================

export { sessionManager };
export {
  activatePdfPageRefSession,
  getPdfPageRefTargetSession,
  matchesPdfPageRefTarget,
  type PdfPageRefTarget,
  type PdfPageRefUpdate,
  type PdfPageRefContent,
  type PdfPageRefRemove,
} from './components/input-bar/pdfPageRefRouting';

// 「引用到对话」无活动会话时的闭环入口（learning-hub / notes / workbench 调用）
export { ensureActiveChatSession } from './pages/ensureActiveChatSession';
export { restoreDraftSession } from './adapters/restoreDraftSession';
export { appendToChatDraft } from './utils/appendToChatDraft';
export { createSelectionRef, selectionToChat, MAX_SELECTION_TEXT_CHARS } from './context/selectionRef';

/** Keep CardForge off the reader's initial load. */
export async function generateCardsFromSelection(input: import('./services/selectionCardGeneration').GenerateCardsFromSelectionInput) {
  const cards = await import('./services/selectionCardGeneration');
  return cards.generateCardsFromSelection(input);
}

/** 校验之前确认过的草稿，不能把同 ID 重建的会话当作原来的接收方。 */
export function isChatDraftReady(store: ChatStoreApi): boolean {
  const { sessionId, isDataLoaded } = store.getState();
  return isDataLoaded && sessionManager.peek(sessionId) === store
    && getAdapterErrorFlag(sessionId)?.code !== 'session_load_failed';
}

export { KbScopePickerHost } from './kbScope/KbScopePickerHost';
export {
  requestChatSessionNavigation,
  requestChatNewSession,
  requestChatPrefill,
  invalidatePendingChatPrefill,
} from './navigation/pendingChatNavigation';

export type {
  ISessionManager,
  CreateSessionOptions,
  SessionManagerEvent,
  SessionManagerEventType,
  SessionManagerListener,
} from './core/session';

// ============================================================================
// Store 工厂
// ============================================================================

export { createChatStore } from './core/store';

// ============================================================================
// Adapters - 后端通信适配器
// ============================================================================

export { ChatV2TauriAdapter } from './adapters';

export type {
  SendOptions,
  SendMessageRequest,
  SessionEventPayload,
  SessionEventType,
  LoadSessionResponse,
  SessionInfo,
  BackendMessage,
  BackendBlock,
  SessionState,
  SessionSettings,
  CreateSessionRequest,
} from './adapters';

// ============================================================================
// Skills - 技能系统
// ============================================================================

export { COURSE_STUDY_SKILL_ID } from './skills/builtin/course-study';
export {
  // 注册表
  skillRegistry,
  getSkill,
  getAutoInvokeSkills,
  // 类型定义
  SKILL_INSTRUCTION_TYPE_ID,
  SKILL_DEFAULT_PRIORITY,
  SKILL_XML_TAG,
  DEFAULT_SKILL_LOAD_CONFIG,
  validateSkillMetadata,
  // 解析器
  parseSkillFile,
  isValidSkillFile,
  extractSkillMetadata,
  // 初始化
  initializeSkillSystem,
  isSkillSystemInitialized,
  resetSkillSystem,
  // 加载器
  loadSkillsFromFileSystem,
  reloadSkills,
  loadSingleSkill,
  // UI 组件
  ActiveSkillBadge,
  ActiveSkillBadgeCompact,
  NoActiveSkillButton,
  SkillSelector,
  // Hooks
  useSkillList,
  useSkillDetails,
  useSkillsByLocation,
  useAutoInvokeSkills,
  useSkillSearch,
  useSkillSummary,
} from './skills';

export type {
  SkillMetadata,
  SkillDefinition,
  SkillLocation,
  SkillLoadConfig,
  SkillResourceMetadata,
  SkillParseResult,
  SkillValidationResult,
  ActiveSkillBadgeProps,
  NoActiveSkillProps,
  SkillSelectorProps,
} from './skills';

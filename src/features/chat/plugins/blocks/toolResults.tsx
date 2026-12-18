/**
 * Built-in `chat.toolResults` contributions: dedicated views of the mcp_tool block, keyed by base tool name.
 * Contributed to the kernel by the official chat UI plugin; the mcp_tool block also uses this table
 * directly before that plugin is installed (or without a kernel Provider).
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowSquareOut, CheckCircle, Eye, FileText, FileXls, Play } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { openDailySprint, type DailySprintPlan } from '@/components/exam-sprint';
import type { SlotContribution } from '@/ui-kernel/slots';
import type { ChatToolResultContribution, ChatToolResultProps } from '@/ui-kernel/contracts/chat';
import type { Block } from '../../core/types/block';
import { CompletionCard, extractCompletionData } from '../../components/CompletionCard';
import { ShellOutputView } from './components';
import { TodoListBlock } from './todoList';
import { PaperSaveBlock } from './paperSave';
import { DesktopCardDraft } from './components/DesktopCardDraft';

// ============================================================================
// Views
// ============================================================================

/** TodoList 工具（永续执行 Agent）：构造 todo_list 块供 TodoListBlock 使用。 */
const TodoToolResult: React.FC<ChatToolResultProps> = ({ block, isStreaming, toolOutput }) => {
  const rawOutput = toolOutput as { result?: Record<string, unknown> } | undefined;
  const todoData = rawOutput?.result || toolOutput;
  const todoBlock: Block = {
    ...block,
    type: 'todo_list',
    toolOutput: todoData,
  };
  return <TodoListBlock block={todoBlock} isStreaming={isStreaming} />;
};

/** PaperSave：专用进度组件显示细粒度下载进度。 */
const PaperSaveToolResult: React.FC<ChatToolResultProps> = ({ block, isStreaming }) => (
  <PaperSaveBlock block={block} isStreaming={isStreaming} />
);

/** attempt_completion：提取逻辑统一走 CompletionCard 的 extractCompletionData（兼容嵌套 result 与 toolInput 回退）。 */
const CompletionToolResult: React.FC<ChatToolResultProps> = ({ toolInput, toolOutput }) => (
  <CompletionCard data={extractCompletionData(toolInput, toolOutput)} />
);

/** 本地 shell 执行工具：stdout/stderr 分栏输出。 */
const ShellToolResult: React.FC<ChatToolResultProps> = ({ toolOutput }) => <ShellOutputView output={toolOutput} />;

/** 根据工具名称获取对应的文件类型图标（DOCX 和 PPTX 都用 FileText）。 */
function getDocToolFileIcon(toolName: string): typeof FileText {
  const stripped = toolName.replace(/^builtin[-:]/, '').replace(/^mcp_/, '');
  if (stripped.startsWith('xlsx')) return FileXls;
  return FileText;
}

/** 从 DOCX/PPTX/XLSX 工具输出中提取 file_id 和 file_name。 */
function extractDocWriteFileInfo(toolOutput: unknown): { fileId: string; fileName: string } | null {
  if (toolOutput && typeof toolOutput === 'object') {
    const output = toolOutput as Record<string, unknown>;
    const fileId = (output.file_id || output.new_file_id) as string | undefined;
    const fileName = (output.file_name || 'document') as string;
    if (fileId) {
      return { fileId, fileName };
    }
  }
  return null;
}

/** 从读取类工具的输出/输入中提取 resource_id 和显示标题。 */
function extractDocReadInfo(toolOutput: unknown, toolInput: Record<string, unknown>): { resourceId: string; title: string } | null {
  let resourceId: string | undefined;
  let title: string | undefined;

  // 优先从 output 中取（后端返回的 resource_id）；output 可能被包裹在 result 中
  if (toolOutput && typeof toolOutput === 'object') {
    const output = toolOutput as Record<string, unknown>;
    const inner = (output.result && typeof output.result === 'object') ? output.result as Record<string, unknown> : output;
    resourceId = inner.resource_id as string | undefined;
    if (inner.metadata && typeof inner.metadata === 'object') {
      const meta = inner.metadata as Record<string, unknown>;
      title = (meta.title || meta.file_name || meta.name) as string | undefined;
    }
  }
  // 回退到 input 参数中的 resource_id
  if (!resourceId && typeof toolInput.resource_id === 'string' && toolInput.resource_id) {
    resourceId = toolInput.resource_id;
  }
  if (!resourceId) return null;
  return { resourceId, title: title || resourceId };
}

/** 从工具输出中提取 note_id（多种字段名，回退到 toolInput）。 */
function extractNoteId(toolOutput: unknown, toolInput: Record<string, unknown>): string | null {
  if (toolOutput && typeof toolOutput === 'object') {
    const output = toolOutput as Record<string, unknown>;
    const noteId = output.note_id || output.noteId || output.id ||
      (output.result && typeof output.result === 'object' && (output.result as Record<string, unknown>).note_id) ||
      (output.result && typeof output.result === 'object' && (output.result as Record<string, unknown>).noteId) ||
      (output.result && typeof output.result === 'object' && (output.result as Record<string, unknown>).id);
    if (typeof noteId === 'string' && noteId) {
      return noteId;
    }
  }
  if (toolInput.note_id && typeof toolInput.note_id === 'string') {
    return toolInput.note_id;
  }
  if (toolInput.noteId && typeof toolInput.noteId === 'string') {
    return toolInput.noteId;
  }
  return null;
}

interface ExtractedSprintBuildResult {
  planSessionId: string;
  selectedCount: number;
  deferredCount: number;
  totalEstimatedMinutes: number;
  empty: boolean;
  spaceId: string | null;
  rootFolderId: string | null;
  defaultDeckId: string | null;
  preloadedPlan: DailySprintPlan | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDailySprintPlanCandidate(value: unknown): value is DailySprintPlan {
  return (
    isPlainRecord(value)
    && typeof value.planSessionId === 'string'
    && value.planSessionId.length > 0
    && isPlainRecord(value.config)
    && isPlainRecord(value.readinessBefore)
    && Array.isArray(value.items)
  );
}

export function extractDailySprintBuildResult(toolOutput: unknown): ExtractedSprintBuildResult | null {
  if (!isPlainRecord(toolOutput)) return null;
  const inner = isPlainRecord(toolOutput.result) ? toolOutput.result : toolOutput;
  const preloadedPlan = isDailySprintPlanCandidate(inner.preloadedPlan)
    ? inner.preloadedPlan
    : isDailySprintPlanCandidate(inner)
      ? inner
      : null;
  const planSessionId =
    typeof inner.planSessionId === 'string' && inner.planSessionId.length > 0
      ? inner.planSessionId
      : preloadedPlan?.planSessionId ?? '';
  if (!planSessionId) return null;

  const configRecord = isPlainRecord(inner.config)
    ? inner.config
    : preloadedPlan?.config
      ? (preloadedPlan.config as unknown as Record<string, unknown>)
      : null;
  const selectedCount =
    typeof inner.selectedCount === 'number' && Number.isFinite(inner.selectedCount)
      ? inner.selectedCount
      : preloadedPlan?.items.length ?? 0;
  const deferredCount =
    typeof inner.deferredCount === 'number' && Number.isFinite(inner.deferredCount)
      ? inner.deferredCount
      : preloadedPlan?.deferredBacklogCount ?? 0;
  const totalEstimatedMinutes =
    typeof inner.totalEstimatedMinutes === 'number' && Number.isFinite(inner.totalEstimatedMinutes)
      ? inner.totalEstimatedMinutes
      : selectedCount > 0
        ? Math.max(
            1,
            Math.round(
              (preloadedPlan?.items.reduce((sum, item) => sum + (item.triage?.estimatedSeconds ?? 0), 0) ?? 60) / 60,
            ),
          )
        : 0;
  const empty = typeof inner.empty === 'boolean' ? inner.empty : selectedCount === 0;

  return {
    planSessionId,
    selectedCount,
    deferredCount,
    totalEstimatedMinutes,
    empty,
    spaceId: typeof configRecord?.spaceId === 'string' ? configRecord.spaceId : null,
    rootFolderId: typeof configRecord?.rootFolderId === 'string' ? configRecord.rootFolderId : null,
    defaultDeckId: typeof configRecord?.defaultDeckId === 'string' ? configRecord.defaultDeckId : null,
    preloadedPlan,
  };
}

/** DOCX/PPTX/XLSX 写入工具：文件引用卡片 + 跳转按钮。 */
const DocWriteActions: React.FC<ChatToolResultProps> = ({ toolName, toolOutput }) => {
  const fileInfo = extractDocWriteFileInfo(toolOutput);
  if (!fileInfo) return null;
  const DocIcon = getDocToolFileIcon(toolName);
  return (
    <div className="mt-2 flex items-center gap-2">
      <DsButton
        variant="ghost"
        size="sm"
        onClick={() => {
          window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
            detail: {
              id: fileInfo.fileId,
              type: 'file',
              title: fileInfo.fileName,
            }
          }));
        }}
        className="bg-muted/30 hover:bg-[var(--interactive-hover)] gap-1.5"
      >
        <DocIcon size={12} />
        <span className="truncate max-w-52">{fileInfo.fileName}</span>
        <ArrowSquareOut size={10} className="text-muted-foreground shrink-0" />
      </DsButton>
    </div>
  );
};

/** DOCX/PPTX/XLSX 读取工具：源文件引用按钮。 */
const DocReadActions: React.FC<ChatToolResultProps> = ({ toolName, toolInput, toolOutput }) => {
  const { t } = useTranslation('chatV2');
  const readInfo = extractDocReadInfo(toolOutput, toolInput);
  if (!readInfo) return null;
  const DocIcon = getDocToolFileIcon(toolName);
  return (
    <DsButton
      variant="ghost"
      size="sm"
      onClick={() => {
        window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
          detail: {
            id: readInfo.resourceId,
            type: 'file',
            title: readInfo.title,
          }
        }));
      }}
      className="mt-2 bg-muted/30 hover:bg-[var(--interactive-hover)] gap-1.5"
    >
      <DocIcon size={12} />
      <Eye size={10} />
      {t('blocks.mcpTool.viewSourceFile')}
    </DsButton>
  );
};

/** 笔记工具跳转按钮。 */
const NoteActions: React.FC<ChatToolResultProps> = ({ toolInput, toolOutput }) => {
  const { t } = useTranslation('chatV2');
  const noteId = extractNoteId(toolOutput, toolInput);
  if (!noteId) return null;
  return (
    <DsButton
      variant="ghost"
      size="sm"
      onClick={() => {
        window.dispatchEvent(new CustomEvent('DSTU_OPEN_NOTE', {
          detail: { noteId, source: 'mcp_tool_block' }
        }));
      }}
      className="mt-2 bg-muted/30 hover:bg-[var(--interactive-hover)]"
    >
      <ArrowSquareOut size={12} />
      {t('timeline.noteTool.openNote')}
    </DsButton>
  );
};

/** 今日冲刺编排工具：一键启动对应的预编排冲刺队列（preloadedPlan）。 */
const DailySprintBuildActions: React.FC<ChatToolResultProps> = ({ block, toolOutput }) => {
  const { t } = useTranslation('review');
  if (block.status === 'error') return null;
  const sprint = extractDailySprintBuildResult(toolOutput);
  if (!sprint) return null;

  if (sprint.empty || sprint.selectedCount === 0) {
    return (
      <div className="@container mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <CheckCircle size={14} className="shrink-0" />
        <span className="min-w-0 truncate">{t('examSprint.toolAction.caughtUp')}</span>
      </div>
    );
  }

  const buttonLabel =
    sprint.totalEstimatedMinutes > 0
      ? t('examSprint.toolAction.startWithMinutes', { minutes: sprint.totalEstimatedMinutes })
      : t('examSprint.toolAction.startNow');

  return (
    <div className="@container mt-2 flex flex-wrap items-center gap-2">
      <DsButton
        variant="ghost"
        size="sm"
        onClick={() => {
          openDailySprint({
            source: 'programmatic',
            spaceId: sprint.spaceId,
            rootFolderId: sprint.rootFolderId,
            defaultDeckIdOverride: sprint.defaultDeckId,
            preloadedPlan: sprint.preloadedPlan,
          });
        }}
        className="bg-muted/30 hover:bg-[var(--interactive-hover)] gap-1.5"
      >
        <Play size={12} weight="fill" />
        <span className="min-w-0 truncate">{buttonLabel}</span>
      </DsButton>
      <span className="min-w-0 truncate text-xs text-muted-foreground">
        {t('examSprint.toolAction.queueSummary', { selected: sprint.selectedCount })}
        {sprint.deferredCount > 0
          ? ` · ${t('examSprint.toolAction.deferredSummary', { deferred: sprint.deferredCount })}`
          : ''}
      </span>
    </div>
  );
};

// ============================================================================
// Table
// ============================================================================

const TODO_TOOLS = ['todo_init', 'todo_update', 'todo_add', 'todo_get'];
const NOTE_TOOLS = ['note_create', 'note_read', 'note_append', 'note_replace', 'note_set', 'note_list', 'note_search'];
const DAILY_SPRINT_BUILD_TOOLS = ['daily_sprint_build'];
const DOC_WRITE_TOOLS = [
  'docx_create', 'docx_replace_text',
  'pptx_create', 'pptx_replace_text',
  'xlsx_create', 'xlsx_replace_text', 'xlsx_edit_cells',
];
const DOC_READ_TOOLS = [
  'docx_read_structured', 'docx_extract_tables', 'docx_get_metadata', 'docx_to_spec',
  'pptx_read_structured', 'pptx_get_metadata', 'pptx_extract_tables', 'pptx_to_spec',
  'xlsx_read_structured', 'xlsx_extract_tables', 'xlsx_get_metadata', 'xlsx_to_spec',
];

const entries = (group: string, tools: readonly string[], value: ChatToolResultContribution) =>
  tools.map((tool): SlotContribution<ChatToolResultContribution> => ({ id: `dstu.ui.chat/tool-result/${group}/${tool}`, key: tool, value }));

export const officialToolResultEntries: readonly SlotContribution<ChatToolResultContribution>[] = Object.freeze([
  ...entries('desktop', ['desktop_prepare_cards'], { placement: 'block', component: DesktopCardDraft,
    when: ({ block, toolName }) => block.status === 'success' && toolName === 'builtin-desktop_prepare_cards' }),
  ...entries('todo', TODO_TOOLS, { placement: 'block', component: TodoToolResult }),
  ...entries('paper-save', ['paper_save'], { placement: 'block', component: PaperSaveToolResult, match: 'qualified' }),
  ...entries('completion', ['attempt_completion'], {
    placement: 'block',
    component: CompletionToolResult,
    match: 'qualified',
    when: ({ block, toolOutput }) => block.status === 'success' && !!toolOutput,
  }),
  ...entries('shell', ['local_shell_execute'], { placement: 'output', component: ShellToolResult, match: 'qualified' }),
  ...entries('doc-write', DOC_WRITE_TOOLS, { placement: 'actions', component: DocWriteActions }),
  ...entries('doc-read', DOC_READ_TOOLS, { placement: 'actions', component: DocReadActions }),
  ...entries('note', NOTE_TOOLS, { placement: 'actions', component: NoteActions }),
  ...entries('daily-sprint', DAILY_SPRINT_BUILD_TOOLS, { placement: 'actions', component: DailySprintBuildActions }),
]);

/**
 * Chat V2 - 活动时间线组件
 *
 * 真正的时间线设计：
 * - 左侧有垂直连接线
 * - 每个节点有圆点标记
 * - 思考节点可展开查看思维链内容
 * - 检索节点可展开查看来源详情
 * - 完全管理 thinking 块的渲染
 * - 支持多轮工具调用场景（按块顺序分组渲染）
 */

import React, { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useTranslation } from 'react-i18next';
import { formatChatAnkiError } from '../../utils/chatAnkiError';
import { getLocalizedSkillName } from '../../skills/utils';
import { skillRegistry } from '../../skills/registry';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { motion, AnimatePresence } from 'framer-motion';
import { useDisclosureMotion } from '../../hooks/useDisclosureMotion';
import { useLiveDurationSeconds } from '../../hooks/useLiveDurationSeconds';
import {
  Brain,
  CaretDown,
  CaretRight,
  CaretUpDown,
  CircleNotch,
  CheckCircle,
  Globe,
  HandPalm,
  ShieldCheck,
  WarningCircle,
  Warning,
  Terminal,
  SquaresFour,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { useStore } from 'zustand';
import type { StoreApi } from 'zustand';
import type { Block } from '../../core/types/block';
import type { BlockingInteraction, ChatStore } from '../../core/types/store';
import { StreamingMarkdownRenderer } from '../renderers';
import { blockRegistry } from '../../registry/blockRegistry';
import { RETRIEVAL_BLOCK_TYPES } from './types';
import { TodoListPanel, type TodoStep, type TodoListOutput } from '../../plugins/blocks/todoList';
import { NoteToolPreview, isNoteTool, type NoteToolPreviewProps } from './NoteToolPreview';
import {
  BrowserHandoffCard,
  BrowserScreenshotSummary,
  BrowserStepMicroCard,
  extractBrowserHandoffData,
  extractBrowserScreenshotSummary,
  isTemplateVisualOutput,
  TemplateToolOutput,
  type BrowserHandoffData,
} from '../../plugins/blocks/components';
import { summarizeBrowserToolBlock } from '../agent-task/blocksDigest';
import {
  getExternalToolProviderName,
  getReadableToolName,
} from '@/features/chat/utils/toolDisplayName';
import { getLocalizedApprovalDescription } from '@/features/chat/utils/approvalDescription';
import { formatToolDurationShort } from '@/features/chat/utils/toolDuration';
import { getToolVisual } from '@/features/chat/utils/toolVisual';
import { TextShimmer } from '../ui/TextShimmer';
import { ToolActivitySweep } from '../ui/ToolActivitySweep';
import { PulseDot } from '@/components/ui/PulseDot';
import { useBlocksByIds } from '../../hooks/useChatStore';
import { CompletionCard, extractCompletionData, isAttemptCompletionTool } from '../CompletionCard';
import {
  getShellCommandDescriptor,
  isShellTimelineTool,
  shellCommandPlaceholder,
  shellCommandVerb,
  ShellCommandTimelineView,
} from './ShellCommandTimelineView';
import {
  isInteractiveActivityItem,
  LIVE_ACTIVITY_VISIBLE_ROWS,
  sliceLiveActivityWindow,
  formatTurnActivitySummary,
  summarizeTurnActivity,
  type LiveActivityItem,
} from './liveActivityEngine';
import {
  BlockLineCollapsible,
  MinDurationShineBadge,
} from './BlockLineCollapsible';
import './ActivityTimeline.css';

// ============================================================================
// 常量定义
// ============================================================================

/** 时间线类型块（会被时间线组件处理的块类型） */
export const TIMELINE_BLOCK_TYPES = [
  'thinking',
  'rag',
  'memory',
  'web_search',
  'academic_search', // 🆕 学术搜索块（arXiv / OpenAlex）
  'multimodal_rag',
  'mcp_tool',
  'ask_user', // 🆕 用户提问块（轻量级问答交互）
  'tool_limit', // 🔧 P2修复：工具递归限制块也应该在时间线中显示，避免分隔时间线
] as const;

/** 判断是否为时间线类型块 */
export function isTimelineBlockType(type: string): boolean {
  return TIMELINE_BLOCK_TYPES.includes(type as typeof TIMELINE_BLOCK_TYPES[number]);
}

/**
 * TODO 工具名列表（支持 builtin- 前缀和无前缀两种格式）
 * 这些工具会被聚合成单个 TodoListPanel 显示
 */
const TODO_TOOL_NAMES = new Set([
  'todo_init', 'todo_update', 'todo_add', 'todo_get',
  'builtin-todo_init', 'builtin-todo_update', 'builtin-todo_add', 'builtin-todo_get',
]);

/** 判断是否为 TODO 工具 */
function isTodoTool(toolName: string | undefined): boolean {
  return toolName ? TODO_TOOL_NAMES.has(toolName) : false;
}

// ============================================================================
// Props
// ============================================================================

export interface ActivityTimelineProps {
  /** 要渲染的块（应该是连续的时间线类型块） */
  blocks: Block[];
  /** 是否正在流式生成 */
  isStreaming?: boolean;
  /** 自定义类名 */
  className?: string;
  /** 🔧 继续执行回调（工具限制节点使用） */
  onContinue?: () => void;
  /** 🆕 打开笔记回调（笔记工具预览使用） */
  onOpenNote?: (noteId: string) => void;
  /** 🆕 当前会话挂起的阻塞审批请求（用于内联渲染 skill_trust_request 等等待审批卡片） */
  pendingBlockingInteraction?: BlockingInteraction | null;
  /** 🆕 当前会话 ID（内联工具审批回执使用） */
  sessionId?: string;
}

// ============================================================================
// 时间线节点数据类型
// ============================================================================

interface TimelineNodeData {
  id: string;
  type: 'thinking' | 'tool' | 'toolGroup' | 'limit' | 'todoList' | 'askUser';
  block: Block;
  // thinking 特有
  content?: string;
  durationSeconds?: number;
  isThinking?: boolean;
  isAborted?: boolean;
  // tool 特有
  toolName?: string;
  toolStatus?: string;
  toolError?: string;
  cardReceipt?: ToolReceipt;
  skillLoad?: ReturnType<typeof skillLoadSummary>;
  toolInput?: Record<string, unknown>;
  toolOutput?: unknown;
  /** 🆕 2026-01-16: 工具调用参数正在生成中 */
  isPreparing?: boolean;
  /** Consecutive, ordinary tool nodes presented as one compact timeline entry. */
  toolNodes?: TimelineNodeData[];
  /** Consecutive browser_* tool nodes rendered with BrowserStepMicroCard. */
  isBrowserGroup?: boolean;
  // todoList 特有（聚合多个 todo 工具块）
  todoBlocks?: Block[];
  todoSteps?: TodoStep[];
  todoIsAllDone?: boolean;
  todoTitle?: string;
  todoMessage?: string;
  // 🆕 P7: 用于 diff 显示
  todoChangedStepId?: string;
  todoToolName?: string;
}

/** 检索类型到工具显示名称的映射（使用连字符格式以匹配 TOOL_DISPLAY_NAME_KEY_MAP） */
const RETRIEVAL_TOOL_NAMES: Record<string, string> = {
  rag: 'builtin-unified_search',
  memory: 'builtin-memory_search',
  web_search: 'builtin-web_search',
  multimodal_rag: 'builtin-unified_search',
  academic_search: 'builtin-arxiv_search',
};

function isBrowserTimelineTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const short = toolName.replace(/^builtin[-:]/, '');
  return short.startsWith('browser_');
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function unwrapTimelineOutputRecord(output: unknown): Record<string, unknown> | null {
  const root = asPlainRecord(output);
  if (!root) return null;
  return asPlainRecord(root.result) ?? root;
}

function firstTimelineString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function extractTimelineUrlHost(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function extractNodeBrowserHandoff(
  node: TimelineNodeData,
  sessionId?: string,
): BrowserHandoffData | null {
  const isBrowser = isBrowserTimelineTool(node.toolName);
  if (!isBrowser && node.toolOutput === undefined) return null;
  return extractBrowserHandoffData(
    node.toolOutput,
    isBrowser ? node.toolError : undefined,
    {
      chatSessionId: sessionId || undefined,
      messageId: node.block.messageId,
      variantId: (node.block as Block & { variantId?: string | null }).variantId ?? null,
      blockId: node.block.id,
      toolCallId: node.block.toolCallId,
      url: typeof node.toolInput?.url === 'string' ? node.toolInput.url : undefined,
    },
  );
}

function isBrowserWaitingUserNode(node: TimelineNodeData): boolean {
  const handoff = extractNodeBrowserHandoff(node);
  return Boolean(handoff && !handoff.handbackResumed);
}

function formatBrowserNodeHeaderHint(
  node: TimelineNodeData,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | undefined {
  if (!isBrowserTimelineTool(node.toolName)) return undefined;
  const short = node.toolName!.replace(/^builtin[-:]/, '');
  const outputObj = unwrapTimelineOutputRecord(node.toolOutput);
  const waitingReason = asPlainRecord(outputObj?.waiting_user_reason)
    ?? asPlainRecord(outputObj?.waitingUserReason);
  const rawUrl = firstTimelineString(
    outputObj?.url,
    node.toolInput?.url,
    outputObj?.origin,
    waitingReason?.origin,
  );
  const host = extractTimelineUrlHost(rawUrl);

  if (short === 'browser_batch') {
    const actions = Array.isArray(node.toolInput?.actions)
      ? (node.toolInput.actions as Array<Record<string, unknown>>)
      : [];
    const stepCount =
      typeof outputObj?.executed_steps === 'number' && Number.isFinite(outputObj.executed_steps)
        ? outputObj.executed_steps
        : actions.length;
    const actionLabels = actions
      .slice(0, 2)
      .map((item) => {
        if (!item || typeof item !== 'object') return '';
        const verb = firstTimelineString(item.kind, item.action, item.type);
        const elem = firstTimelineString(item.element, item.title, item.key);
        if (verb && elem) return `${verb}: ${elem}`;
        return elem || verb || '';
      })
      .filter(Boolean)
      .join(', ');
    const stepLabel = stepCount > 0
      ? t('blocks.mcpTool.browserMicroCard.stepsCount', { count: stepCount, ns: 'chatV2' })
      : undefined;
    const joined = [host, stepLabel, actionLabels].filter(Boolean).join(' · ');
    return joined || undefined;
  }

  if (short === 'browser_tabs') {
    const tabAction = firstTimelineString(outputObj?.tab_action, outputObj?.tabAction, node.toolInput?.action);
    const joined = [host, tabAction].filter(Boolean).join(' · ');
    return joined || undefined;
  }

  const target = firstTimelineString(
    node.toolInput?.element,
    outputObj?.title,
    node.toolInput?.title,
    node.toolInput?.filename,
    node.toolInput?.text,
    node.toolInput?.key,
    node.toolInput?.ref,
  );
  const dedupedTarget =
    target && target !== host && target !== rawUrl
      ? (target.length > 42 ? `${target.slice(0, 42)}…` : target)
      : undefined;

  const joined = [host, dedupedTarget].filter(Boolean).join(' · ');
  return joined || undefined;
}

function toLiveActivityItem(node: TimelineNodeData): LiveActivityItem & { node: TimelineNodeData } {
  const rawBlock = node.block as Block & { requiresUserAction?: boolean };
  const normalizedTool = node.toolName?.replace(/^builtin[-:]/, '') ?? '';
  const waitingUserHandoff = isBrowserWaitingUserNode(node);
  const isInteractiveTool =
    node.type === 'askUser' ||
    normalizedTool === 'ask_user' ||
    normalizedTool === 'secret_request' ||
    normalizedTool === 'approval' ||
    normalizedTool === 'skill_trust_request' ||
    normalizedTool === 'skill_remove' ||
    normalizedTool === 'generative_ui_await';

  return {
    id: node.id,
    kind: isInteractiveTool ? (normalizedTool || 'ask_user') : node.type === 'thinking' ? 'thinking' : 'tool',
    toolName: node.toolName,
    status: node.toolStatus ?? node.block.status,
    requiresUserAction: waitingUserHandoff ? true : rawBlock.requiresUserAction,
    startedAtMs: node.block.startedAt,
    endedAtMs: node.block.endedAt,
    input: node.toolInput,
    node,
  };
}

function canMergeBrowserNode(node: TimelineNodeData | undefined): node is TimelineNodeData {
  return node?.type === 'tool'
    && isBrowserTimelineTool(node.toolName)
    && !isInteractiveActivityItem(toLiveActivityItem(node));
}

function mergeConsecutiveBrowserNodes(nodes: TimelineNodeData[]): TimelineNodeData[] {
  const merged: TimelineNodeData[] = [];

  for (let index = 0; index < nodes.length;) {
    const node = nodes[index];
    if (!canMergeBrowserNode(node)) {
      merged.push(node);
      index += 1;
      continue;
    }

    const group = [node];
    while (canMergeBrowserNode(nodes[index + group.length])) {
      group.push(nodes[index + group.length]);
    }

    if (group.length === 1) {
      merged.push(node);
    } else {
      merged.push({
        id: `browser-group-${group[0].id}-${group[group.length - 1].id}`,
        type: 'toolGroup',
        isBrowserGroup: true,
        block: group[0].block,
        toolNodes: group,
      });
    }
    index += group.length;
  }

  return merged;
}

function canMergeToolNode(node: TimelineNodeData | undefined): node is TimelineNodeData {
  return node?.type === 'tool'
    && !node.cardReceipt
    && !node.skillLoad
    && !isBrowserTimelineTool(node.toolName)
    && !isTodoTool(node.toolName)
    && !isNoteTool(node.toolName)
    && !isAttemptCompletionTool(node.toolName)
    && !isInteractiveActivityItem(toLiveActivityItem(node));
}

function mergeConsecutiveToolNodes(nodes: TimelineNodeData[]): TimelineNodeData[] {
  const merged: TimelineNodeData[] = [];

  for (let index = 0; index < nodes.length;) {
    const node = nodes[index];
    if (!canMergeToolNode(node)) {
      merged.push(node);
      index += 1;
      continue;
    }

    const group = [node];
    while (canMergeToolNode(nodes[index + group.length])) {
      group.push(nodes[index + group.length]);
    }

    if (group.length === 1 && !isShellTimelineTool(node.toolName)) {
      merged.push(node);
    } else {
      merged.push({
        id: `tool-group-${group[0].id}-${group[group.length - 1].id}`,
        type: 'toolGroup',
        block: group[0].block,
        toolNodes: group,
      });
    }
    index += group.length;
  }

  return merged;
}

/**
 * 从 TODO 工具块中提取最新的任务列表状态
 * 优先从 todo_get 或 todo_init 获取完整 steps，否则从最新的 todo_update 推断
 */
function extractTodoStepsFromBlocks(todoBlocks: Block[]): {
  steps: TodoStep[];
  title?: string;
  isAllDone?: boolean;
  message?: string;
} {
  let steps: TodoStep[] = [];
  let title: string | undefined;
  let isAllDone: boolean | undefined;
  let message: string | undefined;

  // 遍历所有 todo 块，取最新的完整状态
  for (const block of todoBlocks) {
    const output = block.toolOutput as TodoListOutput | { result?: TodoListOutput } | undefined;
    if (!output) continue;

    // 处理嵌套的 result 结构
    const data = (output as { result?: TodoListOutput }).result || output as TodoListOutput;
    
    if (data.steps && data.steps.length > 0) {
      steps = data.steps;
      title = data.title || title;
      isAllDone = data.isAllDone;
      message = data.message;
    } else if (data.title) {
      title = data.title;
    }
    
    // 更新 isAllDone 和 message（即使没有 steps）
    if (data.isAllDone !== undefined) {
      isAllDone = data.isAllDone;
    }
    if (data.message) {
      message = data.message;
    }
  }

  return { steps, title, isAllDone, message };
}

/**
 * Shell preflight is an internal phase of one command lifecycle. Keep the
 * audit blocks in persistence, but avoid rendering every root retry as a
 * separate user-visible timeline event.
 */
function hiddenShellPreflightIds(blocks: Block[]): Set<string> {
  const groups = new Map<string, { preflightIds: string[]; hasExecute: boolean }>();

  for (const block of blocks) {
    if (block.type !== 'mcp_tool' || !isShellTimelineTool(block.toolName)) continue;
    const descriptor = getShellCommandDescriptor({
      toolName: block.toolName,
      toolInput: block.toolInput as Record<string, unknown> | undefined,
      toolOutput: block.toolOutput,
      toolError: block.error,
      toolStatus: block.status,
    });
    if (!descriptor) continue;

    const commandKey = descriptor.command.trim();
    if (!commandKey) continue;
    const group = groups.get(commandKey) ?? { preflightIds: [], hasExecute: false };
    if (descriptor.kind === 'execute') {
      group.hasExecute = true;
    } else {
      group.preflightIds.push(block.id);
    }
    groups.set(commandKey, group);
  }

  const hidden = new Set<string>();
  for (const group of groups.values()) {
    const visiblePreflightCount = group.hasExecute ? 0 : 1;
    group.preflightIds
      .slice(0, Math.max(0, group.preflightIds.length - visiblePreflightCount))
      .forEach((id) => hidden.add(id));
  }
  return hidden;
}

/**
 * 将 blocks 转换为时间线节点数据
 * 按块顺序保持，每个块对应一个节点
 * 🔧 P6修复：每个 TODO 工具调用都完整显示其当时的状态
 * 🔧 P7修复：isThinking 需要同时检查 block.status 和 isStreaming，
 *           避免数据恢复后（activeBlockIds 为空）错误显示加载状态
 */
function blocksToTimelineNodes(
  blocks: Block[],
  t: (key: string, options?: Record<string, unknown>) => string,
  isStreaming: boolean = false
): TimelineNodeData[] {
  const nodes: TimelineNodeData[] = [];
  const hiddenPreflightIds = hiddenShellPreflightIds(blocks);
  const effectiveBlockCount = blocks.filter(
    (b) =>
      !(b.type === 'mcp_tool' && hiddenPreflightIds.has(b.id)) &&
      !(b.type === 'tool_limit' && b.status === 'running'),
  ).length;

  for (const block of blocks) {
    
    if (block.type === 'thinking') {
      // 🔧 P7修复：isThinking 需要同时满足：
      // 1. block.status === 'running'（块级状态）
      // 2. isStreaming === true（会话级流式状态，基于 activeBlockIds）
      // 这样当数据从后端恢复时，即使 block.status 仍是 'running'，
      // 只要 activeBlockIds 为空（isStreaming=false），也不会错误显示加载状态
      const isThinking = block.status === 'running' && isStreaming;
      let durationSeconds = 0;
      if (block.startedAt) {
        const endTime = block.endedAt || Date.now();
        durationSeconds = Math.ceil((endTime - block.startedAt) / 1000);
      }
      nodes.push({
        id: block.id,
        type: 'thinking',
        block,
        content: block.content || '',
        durationSeconds,
        isThinking,
        isAborted: block.aborted === true,
      });
    } else if (block.type === 'mcp_tool') {
      if (hiddenPreflightIds.has(block.id)) continue;
      // 🆕 检测是否为 TODO 工具
      if (isTodoTool(block.toolName)) {
        // 🔧 P6修复：每个 TODO 工具调用都完整显示其当时的状态
        const { steps, title, isAllDone, message } = extractTodoStepsFromBlocks([block]);
        
        // 🆕 P7: 提取本次变更的 stepId（用于 diff 显示）
        const toolOutput = block.toolOutput as { stepId?: string; result?: { stepId?: string } } | undefined;
        const changedStepId = toolOutput?.stepId || toolOutput?.result?.stepId;
        
        if (steps.length > 0) {
          nodes.push({
            id: `todoList-${block.id}`,
            type: 'todoList',
            block,
            todoBlocks: [block],
            todoSteps: steps,
            todoIsAllDone: isAllDone,
            todoTitle: title,
            todoMessage: message,
            todoChangedStepId: changedStepId,
            todoToolName: block.toolName,
          });
        } else {
          // 如果没有 steps 数据（可能是 running/preparing 状态），显示为工具节点
          nodes.push({
            id: block.id,
            type: 'tool',
            block,
            toolName: block.toolName || t('blocks.mcpTool.unknownTool'),
            toolStatus: block.status,
            toolError: block.error,
            toolInput: block.toolInput as Record<string, unknown> | undefined,
            toolOutput: block.toolOutput,
            isPreparing: block.isPreparing, // 🆕 2026-01-16: 传递 preparing 状态
          });
        }
      } else {
        // 普通工具调用块
        nodes.push({
          id: block.id,
          type: 'tool',
          block,
          cardReceipt: cardToolReceipt(block),
          skillLoad: skillLoadSummary(block),
          toolName: block.toolName || t('blocks.mcpTool.unknownTool'),
          toolStatus: block.status,
          toolError: block.error,
          toolInput: block.toolInput as Record<string, unknown> | undefined,
          toolOutput: block.toolOutput,
          isPreparing: block.isPreparing, // 🆕 2026-01-16: 传递 preparing 状态
        });
      }
    } else if (RETRIEVAL_BLOCK_TYPES.includes(block.type as typeof RETRIEVAL_BLOCK_TYPES[number])) {
      // 🔧 检索类型统一作为工具节点显示
      // 学术搜索块有 arxiv_search / scholar_search 两个工具：按块上的实际工具名显示（否则 OpenAlex 检索也显示成「arXiv 搜索」）
      const academicTool = block.type === 'academic_search'
        ? block.toolName?.replace(/^builtin[-:]/, '')
        : undefined;
      const toolName = (academicTool === 'arxiv_search' || academicTool === 'scholar_search' ? `builtin-${academicTool}` : undefined)
        || RETRIEVAL_TOOL_NAMES[block.type] || block.toolName || block.type;
      nodes.push({
        id: block.id,
        type: 'tool',
        block,
        toolName,
        toolStatus: block.status,
        toolError: block.error,
        toolInput: block.toolInput as Record<string, unknown> | undefined,
        toolOutput: block.toolOutput,
      });
    } else if (block.type === 'ask_user') {
      const hasInteractiveFlag = (block as Block & { requiresUserAction?: boolean }).requiresUserAction === true;
      // 🆕 活跃的 ask_user 在输入栏渲染，时间线中跳过（长流式滑动窗或显式交互标记时保留以支持 Hoisting）
      if (block.status === 'running' && !hasInteractiveFlag && effectiveBlockCount <= LIVE_ACTIVITY_VISIBLE_ROWS) continue;
      // 已完成或被提升的 ask_user 作为 askUser 节点渲染完整卡片
      nodes.push({
        id: block.id,
        type: 'askUser',
        block,
      });
    } else if (block.type === 'tool_limit') {
      // 🆕 活跃的 tool_limit 在输入栏渲染，时间线中跳过
      if (block.status === 'running') continue;
      // 🔧 P2修复：工具递归限制块
      nodes.push({
        id: block.id,
        type: 'limit',
        block,
        content: block.content || '',
      });
    }
  }

  const browserMergedNodes = mergeConsecutiveBrowserNodes(nodes);

  if (browserMergedNodes.length > LIVE_ACTIVITY_VISIBLE_ROWS) {
    return browserMergedNodes;
  }

  return mergeConsecutiveToolNodes(browserMergedNodes);
}

// ============================================================================
// 时间线节点子组件
// ============================================================================

interface TimelineNodeProps {
  isFirst?: boolean;
  isLast?: boolean;
  isActive?: boolean;
  /** @deprecated 圆点已改为纯装饰（★ 低-9 修复），展开交互收敛到标题按钮 */
  isClickable?: boolean;
  isExpanded?: boolean;
  /** @deprecated 同上：交互收敛到标题按钮，此回调不再被圆点消费 */
  onToggle?: () => void;
  /** Disclosure pattern: id of the panel this dot/trigger controls. */
  contentId?: string;
  /** 可选：替换默认圆点的装饰图标（非交互） */
  icon?: React.ReactNode;
  /** 隐藏节点圆点，仅保留连接线 */
  hideDot?: boolean;
  children: React.ReactNode;
}

const TimelineNode: React.FC<TimelineNodeProps> = ({
  icon,
  children,
}) => {
  return (
    <div className="activity-timeline__node flex gap-1.5">
      {/* Fixed icon column keeps every tool label on one visual axis (center at x=10px). */}
      <div className="activity-timeline-icon-column flex shrink-0 items-center justify-center">
        {icon && (
          <div
            aria-hidden="true"
            className="relative z-10 inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--shell-workspace-panel,var(--surface-root))] leading-none"
          >
            {icon}
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        {children}
      </div>
    </div>
  );
};

// ============================================================================
// 思考节点渲染组件
// ============================================================================

interface ThinkingNodeContentProps {
  node: TimelineNodeData;
  isFirst: boolean;
  isLast: boolean;
  hasTimelineError?: boolean;
}

function readAutoCollapseSetting(): boolean {
  if (typeof document === 'undefined') return true;
  return document.documentElement.getAttribute('data-auto-collapse-thinking') !== 'false';
}

function isNarrowTimelineViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(max-width: 639.98px)').matches;
}

/**
 * 判定思考链或工具调用组在流式完成时是否应该自动折叠收起：
 * - 当内部存在错误（hasError === true，例如工具执行失败 status === 'error'）时，绝不自动折叠（返回 false）；
 * - 当用户已手动展开/收起（userManuallyToggled === true）时，尊重用户意图，不自动折叠（返回 false）；
 * - 否则按全局自动折叠设置判定。
 */
export function shouldAutoCollapseTimelineOnComplete(
  hasError: boolean,
  userManuallyToggled = false,
): boolean {
  if (hasError || userManuallyToggled) {
    return false;
  }
  return readAutoCollapseSetting();
}

/**
 * 预览窗距底部小于该值即视为"贴底"，继续自动跟随。
 * 留 48px 尾巴：用户手指/滚轮停在底部附近时不打断阅读。
 */
const PEEK_FOLLOW_THRESHOLD_PX = 48;

/**
 * 跟随时的「落位 / 滑动」分界：距底不超过这么多像素就直接瞬移落位。
 *
 * 为什么不全用平滑滚动：流式期间每个 token 都会追加内容，一次只长几像素。
 * 每帧重启一次约 300ms 的平滑动画，动画永远走不完，结果是内容"卡着不跟"，
 * 比瞬移更像卡顿。小步瞬移在视觉上本来就无感，只有跨段落这类大跳跃才值得
 * 滑过去——让用户看清中间发生了什么。
 */
const PEEK_SNAP_THRESHOLD_PX = 96;

const ThinkingNodeContentInner: React.FC<ThinkingNodeContentProps> = ({
  node,
  isFirst,
  isLast,
  hasTimelineError = false,
}) => {
  const { t } = useTranslation('chatV2');
  const disclosureMotion = useDisclosureMotion();
  const contentId = useId();

  const [, forceRerender] = useReducer((x: number) => x + 1, 0);

  const handleSettingsChanged = useCallback((e: Event) => {
    const detail = (e as CustomEvent).detail;
    if (detail?.settingKey === 'thinking.auto_collapse') {
      forceRerender();
    }
  }, []);
  useEventRegistry(
    [{ target: 'window', type: 'systemSettingsChanged', listener: handleSettingsChanged }],
    [handleSettingsChanged]
  );

  const liveDurationSeconds = useLiveDurationSeconds(
    node.block.startedAt,
    node.block.endedAt,
    !!node.isThinking,
  );
  const displayDurationSeconds = node.isThinking
    ? liveDurationSeconds
    : (node.durationSeconds ?? liveDurationSeconds);
  const hasError = Boolean(hasTimelineError || node.block.status === 'error' || node.block.error);
  const autoCollapseEnabled = readAutoCollapseSetting();
  const isNarrowViewport = isNarrowTimelineViewport();
  const [isExpanded, setIsExpanded] = useState(() => {
    if (hasError) return true;
    if (isNarrowTimelineViewport()) return false;
    if (node.isThinking) return true;
    return !autoCollapseEnabled;
  });
  const isManuallyControlled = useRef(false);
  /**
   * 用户是否点过触发器。思考中的中间态只是"预览窗"，用户一旦表达意图
   * （展开看全文 / 收起）就升级为显式意图，不再被自动逻辑接管。
   */
  const [isUserToggled, setIsUserToggled] = useState(false);

  useEffect(() => {
    if (isManuallyControlled.current) return;
    if (hasError) {
      setIsExpanded(true);
    } else if (isNarrowViewport) {
      // 窄屏（<640px）默认折叠为单行「已思考用时 X 秒」，不霸占首屏正文视口
      setIsExpanded(false);
    } else if (node.isThinking || node.isAborted) {
      // 用户主动「停止生成」时保留已流式展示的思考内容，不自动折叠成孤立的「已停止思考」一行
      setIsExpanded(true);
    } else if (autoCollapseEnabled && shouldAutoCollapseTimelineOnComplete(hasError, isManuallyControlled.current)) {
      setIsExpanded(false);
    }
  }, [node.isThinking, node.isAborted, autoCollapseEnabled, hasError, isNarrowViewport]);

  const toggleExpanded = useCallback(() => {
    isManuallyControlled.current = true;
    setIsUserToggled(true);
    setIsExpanded((prev) => !prev);
  }, []);

  const hasContent = !!(node.content || node.isThinking);
  /** 中间态：仍在思考、且用户没有手动接管 → 固定预览窗 + 上下渐隐 */
  const isPeeking = node.isThinking && !isUserToggled;
  const disclosureIconKey = !hasContent ? null : node.isThinking ? 'thinking' : isExpanded ? 'expanded' : 'collapsed';
  const disclosureIcon = disclosureIconKey === 'thinking'
    ? <CaretUpDown size={12} weight="bold" />
    : disclosureIconKey === 'expanded'
      ? <CaretDown size={12} weight="bold" />
      : <CaretRight size={12} weight="bold" />;

  const paragraphs = useMemo(
    () => (node.content ?? '')
      .split('\n\n')
      .map(p => p.trim())
      .filter(Boolean),
    [node.content],
  );

  /**
   * 中间态的固定预览窗跟随最新推理：内容追加就把窗口滚到底。
   *
   * 四条约束：
   * - 只有 isPeeking（思考中且用户没接管）才跟随；展开态是正常文档流，
   *   用户接管后也不该被程序滚动拽走。
   * - 用户自己往上翻看就停止跟随，回到底部才恢复（pinnedToBottom 账本）。
   * - 用 rAF：等 markdown 渲染器把新段落写进 DOM 再滚，否则 scrollHeight 还是旧值。
   * - 跟随时区分「瞬移落位」与「平滑滑动」，小步瞬移、大步滑动（见下方阈值注释）。
   */
  const peekViewportRef = useRef<HTMLDivElement>(null);
  const isPeekPinnedRef = useRef(true);
  /** 本次滚动是我们自己发起的：平滑动画期间的中间帧不算「用户上滚」 */
  const isPeekFollowingRef = useRef(false);

  /** 用户翻看时记账：距底太远就不再自动跟随 */
  const handlePeekScroll = useCallback(() => {
    const el = peekViewportRef.current;
    if (!el) return;
    const maxScrollTop = el.scrollHeight - el.clientHeight;
    const isNearBottom = maxScrollTop - el.scrollTop < PEEK_FOLLOW_THRESHOLD_PX;
    if (isPeekFollowingRef.current) {
      // 平滑滚动自身的中间态不改判「用户上滚」；真的滑到底后才解除标记，
      // 这样下一次用户翻看仍然能被正常记账。
      if (isNearBottom) isPeekFollowingRef.current = false;
      return;
    }
    isPeekPinnedRef.current = isNearBottom;
  }, []);

  useEffect(() => {
    if (!isPeeking) {
      isPeekPinnedRef.current = true;
      isPeekFollowingRef.current = false;
      return;
    }
    const el = peekViewportRef.current;
    if (!el || !isPeekPinnedRef.current) return;
    const frame = requestAnimationFrame(() => {
      const maxScrollTop = el.scrollHeight - el.clientHeight;
      const distance = maxScrollTop - el.scrollTop;
      if (distance <= 1) return;

      const reduceMotion =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduceMotion || distance <= PEEK_SNAP_THRESHOLD_PX || typeof el.scrollTo !== 'function') {
        el.scrollTop = el.scrollHeight;
        return;
      }
      // 大跳跃才滑过去；标记期间动画帧不参与「用户上滚」判定
      isPeekFollowingRef.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [isPeeking, node.content, paragraphs.length]);

  return (
    <TimelineNode
      isFirst={isFirst}
      isLast={isLast}
      isActive={node.isThinking}
      isClickable={hasContent}
      isExpanded={isExpanded}
      onToggle={toggleExpanded}
      contentId={contentId}
      icon={
        <Brain
          size={15}
          weight={node.isThinking ? 'fill' : 'regular'}
          className="text-primary"
        />
      }
    >
      <div
        className={cn(
          'thinking-summary-row flex w-full max-w-full items-center pb-0.5',
          isExpanded && 'thinking-summary-row--pinned'
        )}
      >
        <DsButton
          variant="ghost"
          size="sm"
          onClick={hasContent ? toggleExpanded : undefined}
          disabled={!hasContent}
          aria-expanded={hasContent ? isExpanded : undefined}
          aria-controls={hasContent ? contentId : undefined}
          className={cn(
            'thinking-summary-trigger activity-timeline-thinking-trigger activity-timeline-summary w-full !h-7 !min-h-0 !justify-start !gap-1.5 !px-0 !py-0 !leading-7 rounded-[var(--radius-shell-control)] transition-colors group',
            // coarse 指针：视觉保持 28px 行高，伪元素纵向扩到 44px 命中区
            "[@media(pointer:coarse)]:relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:-inset-y-2 [@media(pointer:coarse)]:after:content-['']",
            'text-muted-foreground hover:text-foreground',
            'focus-visible:text-foreground',
            hasContent && 'hover:text-foreground cursor-pointer',
            'disabled:cursor-default disabled:hover:!bg-transparent'
          )}
        >
          {node.isThinking ? (
            <TextShimmer className="activity-timeline-summary" duration={1.5} spread={3}>
              {t('timeline.thinking.inProgress', { seconds: liveDurationSeconds })}
            </TextShimmer>
          ) : node.isAborted ? (
            <span className="activity-timeline-summary text-muted-foreground/80">
              {t('timeline.thinking.stopped')}
            </span>
          ) : (
            <span className="activity-timeline-summary">
              {/* 展开态是"挂顶的锚"，说清楚是思考本身花了多久；收起态退成一行余量 */}
              {isExpanded
                ? t('timeline.thinking.completed', { seconds: displayDurationSeconds })
                : t('timeline.thinking.collapsed', { seconds: displayDurationSeconds })}
            </span>
          )}
          {hasContent && (disclosureIconKey ? (
            /* 三态各有各的朝向：思考中=上下（中间态），展开=向下（点此收起），收起=向右（点此展开）。
               key 变化触发重挂载 → initial 的 -90° 旋转重播，得到"翻面"手感；
               不再用常驻 rotate:90，否则向下箭头会被转成向左。 */
            <motion.span
              key={disclosureIconKey}
              aria-hidden="true"
              className="flex-shrink-0 inline-flex items-center justify-center text-muted-foreground/50 group-hover:text-foreground/70"
              initial={{ rotate: -90, opacity: 0 }}
              animate={{ rotate: 0, opacity: 1 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
            >
              {disclosureIcon}
            </motion.span>
          ) : null)}
        </DsButton>
      </div>

      <AnimatePresence initial={false}>
        {isExpanded && node.content && (
          <motion.div
            {...disclosureMotion}
            id={contentId}
            role="region"
            aria-label={t('timeline.thinking.contentLabel')}
            className="activity-timeline-thinking-details overflow-hidden"
          >
            {/* 中间态走固定预览窗（高度 + 上下渐隐）；用户接管后撤掉限制，全部展开 */}
            <div
              ref={peekViewportRef}
              onScroll={handlePeekScroll}
              className={cn(
                'activity-timeline-thinking-peek',
                !isPeeking && 'activity-timeline-thinking-peek--expanded'
              )}
            >
              <div className="activity-timeline-thinking-content py-2 pl-2 pr-1 text-muted-foreground">
                <div className="space-y-2">
                  {paragraphs.map((paragraph, idx, arr) => (
                    <div key={idx} className="thinking-chain-content text-muted-foreground">
                      <StreamingMarkdownRenderer
                        content={paragraph}
                        isStreaming={!!node.isThinking && idx === arr.length - 1}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </TimelineNode>
  );
};

/**
 * 🚀 节点级 memo：时间线任一块更新都会重建全部 node 对象（blocksToTimelineNodes），
 * 若不做比较，流式期间每个 chunk 会让所有节点全量重渲染。
 * store 对块做不可变更新（只有变化的块换引用），因此按 block 引用 +
 * 派生自会话级 isStreaming 的字段比较即可精确跳过未变化的节点。
 */
const ThinkingNodeContent = React.memo(
  ThinkingNodeContentInner,
  (prev, next) =>
    prev.node.block === next.node.block &&
    prev.node.isThinking === next.node.isThinking &&
    prev.isFirst === next.isFirst &&
    prev.isLast === next.isLast &&
    prev.hasTimelineError === next.hasTimelineError
);

/** 参数值预览：截断长字符串；对象序列化加 try/catch（循环引用不崩）并截断超大 JSON */
function formatParamPreview(value: unknown): string {
  if (typeof value === 'string') {
    return value.length > 50 ? value.slice(0, 50) + '...' : value;
  }
  try {
    const json = JSON.stringify(value) ?? String(value);
    return json.length > 200 ? json.slice(0, 200) + '...' : json;
  } catch {
    return String(value);
  }
}

// ============================================================================
// 🔧 L-016: 工具输出摘要组件
// 改善通用工具输出的可读性，特别是含 items 数组的列表/搜索结果
// ============================================================================

const ToolOutputSummary: React.FC<{ output: unknown; forceScreenshotTool?: boolean }> = ({
  output,
  forceScreenshotTool = false,
}) => {
  const { t } = useTranslation('chatV2');

  const screenshotSummary = extractBrowserScreenshotSummary(output, { forceScreenshotTool });
  if (screenshotSummary) {
    return <BrowserScreenshotSummary data={screenshotSummary} />;
  }

  const browserHandoff = extractBrowserHandoffData(output);
  if (browserHandoff) {
    return <BrowserHandoffCard data={browserHandoff} />;
  }

  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const root = output as Record<string, unknown>;
    const obj = root.result && typeof root.result === 'object' && !Array.isArray(root.result)
      ? root.result as Record<string, unknown>
      : root;
    const loadedSkillIds = Array.isArray(obj.loaded_skill_ids)
      ? obj.loaded_skill_ids.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
    const loadedToolNames = Array.isArray(obj.loaded_tool_names)
      ? obj.loaded_tool_names.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
    const message = typeof obj.message === 'string' ? obj.message : '';

    if (loadedSkillIds.length > 0 || loadedToolNames.length > 0 || message) {
      return (
        <div className="space-y-1">
          {loadedSkillIds.length > 0 && (
            <div className="space-y-0.5">
              <div className="text-foreground/80">{t('timeline.tool.loadedSkills')}</div>
              <div className="flex flex-wrap gap-1.5">
                {loadedSkillIds.map((skillId) => (
                  <span
                    key={skillId}
                    className="inline-flex items-center rounded-full border border-border/50 bg-background/70 px-2 py-0.5 text-caption text-foreground"
                  >
                    {skillId}
                  </span>
                ))}
              </div>
            </div>
          )}

          {loadedToolNames.length > 0 && (
            <div className="space-y-0.5">
              <div className="text-foreground/80">{t('timeline.tool.loadedTools')}</div>
              <div className="flex flex-wrap gap-1.5">
                {loadedToolNames.map((toolName) => (
                  <code
                    key={toolName}
                    className="inline-flex items-center rounded-md border border-border/40 bg-background/60 px-1.5 py-0.5 text-caption text-muted-foreground"
                  >
                    {toolName}
                  </code>
                ))}
              </div>
            </div>
          )}

          {message && <div>{message}</div>}
        </div>
      );
    }
  }

  if (typeof output === 'string') {
    return <>{output.length > 100 ? output.slice(0, 100) + '...' : output || t('timeline.tool.noOutput')}</>;
  }

  if (Array.isArray(output)) {
    return <span className="italic">{t('timeline.tool.arrayResult', { count: output.length })}</span>;
  }

  if (output && typeof output === 'object') {
    const obj = output as Record<string, unknown>;

    // 含 items 数组的对象（如 resource_list / resource_search / folder_list 结果）
    if (Array.isArray(obj.items)) {
      const items = obj.items as Array<Record<string, unknown>>;
      const count = (typeof obj.count === 'number' ? obj.count : items.length);
      if (items.length === 0) {
        return <span className="italic">{t('timeline.tool.emptyResult')}</span>;
      }
      const previewItems = items.slice(0, 3);
      return (
        <div className="space-y-0.5">
          <span className="italic">{t('timeline.tool.itemsResult', { count })}</span>
          {previewItems.map((item, idx) => (
            <div key={idx} className="flex gap-1.5 pl-2 truncate">
              <span className="text-muted-foreground/60">•</span>
              <span className="truncate">
                {(item.name as string) || (item.title as string) || (item.id as string) || JSON.stringify(item).slice(0, 60)}
              </span>
            </div>
          ))}
          {items.length > 3 && (
            <span className="pl-2 text-muted-foreground/60">
              {t('timeline.tool.moreItems', { count: items.length - 3 })}
            </span>
          )}
        </div>
      );
    }

    // 含 content 字段的对象（如 resource_read 结果）
    if (typeof obj.content === 'string') {
      const content = obj.content as string;
      return <>{content.length > 100 ? content.slice(0, 100) + '...' : content}</>;
    }

    // 其他对象：紧凑 JSON 预览
    try {
      const json = JSON.stringify(output);
      return <span className="font-mono text-caption break-all">{json.length > 120 ? json.slice(0, 120) + '...' : json}</span>;
    } catch {
      return <span className="italic">{t('timeline.tool.objectResult')}</span>;
    }
  }

  return <>{String(output)}</>;
};

// ============================================================================
// 工具节点渲染组件
// ============================================================================

interface ToolNodeContentProps {
  node: TimelineNodeData;
  isFirst: boolean;
  isLast: boolean;
  /** 🔧 P7修复：会话级流式状态，用于修正 toolStatus='running' 的显示 */
  isStreaming?: boolean;
  pendingBlockingInteraction?: BlockingInteraction | null;
  sessionId?: string;
}

const INVOKE_TOOL_NAMES = new Set(['invoke_tool', 'builtin-invoke_tool', 'builtin:invoke_tool', 'mcp_invoke_tool']);

function invokeTarget(input: unknown): string | undefined {
  const fields = asPlainRecord(input);
  if (!fields) return undefined;
  const value = Object.hasOwn(fields, 'tool') ? fields.tool : fields.name;
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

// Only preparing invoke_tool blocks carry the invocation envelope in content.
// Read a complete first field while args are streaming, never inspect nested args.
function preparingInvokeTarget(content: string): string | undefined {
  const comma = content.indexOf(',');
  if (comma >= 0) {
    try {
      const target = invokeTarget(JSON.parse(content.slice(0, comma) + '}'));
      if (target) return target;
    } catch { /* The first field may itself be incomplete. */ }
  }
  if (!content.trimEnd().endsWith('}')) return undefined;
  try { return invokeTarget(JSON.parse(content)); }
  catch { return undefined; }
}

interface ToolReceipt {
  tone: 'error' | 'warning' | 'neutral';
  label: string;
  count?: number;
  detail?: string;
  batchProgress?: string;
  previewFailed?: boolean;
  conflict?: boolean;
}

// A successful tool call may report a partial update or an unsuccessful background job.
// Keep these results visible outside a generic "completed tools" group.
function cardToolReceipt(block: Block): ToolReceipt | undefined {
  if (block.status !== 'success') return;
  const tool = INVOKE_TOOL_NAMES.has(block.toolName ?? '') ? invokeTarget(block.toolInput) : block.toolName;
  const short = tool?.replace(/^builtin[-:]/, '');
  const batch = short === 'chatanki_batch_update_cards' || short === 'chatanki_delete_cards';
  const mutation = batch || short === 'chatanki_update_card' || short === 'chatanki_delete_card' || short === 'chatanki_add_cards';
  if (!mutation && short !== 'chatanki_wait' && short !== 'chatanki_status') return;
  const result = unwrapTimelineOutputRecord(block.toolOutput);
  if (!result) return;
  if (mutation) {
    // A retry is a separate operation. Keep this call's own counts and outcome.
    switch (result.status) {
      case 'partial': {
        const done = short === 'chatanki_delete_cards' ? result.deleted : result.updated;
        const total = result.total;
        const previewFailed = asPlainRecord(result.uiSync)?.status === 'failed';
        const saved = batch ? typeof done === 'number' && done > 0 && done === total : result.mutationApplied === true;
        if (previewFailed && saved) {
          return { tone: 'warning', label: 'timeline.tool.cardsSavedPreviewFailed', previewFailed };
        }
        const batchProgress = batch && typeof done === 'number' && typeof total === 'number'
          ? `${done}/${total}` : undefined;
        const conflict = typeof result.conflicts === 'number' && result.conflicts > 0;
        return { tone: 'warning', label: 'blocks.workbenchOps.status.partial', batchProgress, previewFailed, conflict };
      }
      case 'blocked':
      case 'conflict':
      case 'rejected':
      case 'failed':
        return { tone: 'error', label: 'blocks.workbenchOps.status.error', conflict: result.status === 'conflict' };
      default:
        return;
    }
  }
  const issue = Array.isArray(result.issues) ? asPlainRecord(result.issues[0]) : null;
  const detail = firstTimelineString(result.finalError, result.error, issue?.detail);
  switch (result.workflowStatus ?? result.finalStatus ?? result.status) {
    case 'error':
    case 'failed':
      return { tone: 'error', label: 'timeline.tool.failed', detail };
    case 'completed_with_errors':
    case 'completed_with_warnings': {
      const count = result.availableCards ?? result.usableCards;
      return result.deliveryStatus === 'ready' && typeof count === 'number'
        ? { tone: 'warning', label: 'timeline.tool.cardsAvailable', count, detail }
        : { tone: 'warning', label: 'timeline.tool.cardWarning', detail };
    }
    case 'timeout':
      return { tone: 'warning', label: 'timeline.tool.cardWaitTimeout', detail };
    case 'paused':
      return { tone: 'neutral', label: 'timeline.tool.cardPaused' };
    case 'cancelled':
      return { tone: 'neutral', label: 'timeline.tool.cardCancelled' };
    case 'running':
    case 'generating':
      return { tone: 'neutral', label: 'timeline.tool.running' };
    default:
      return undefined;
  }
}

function skillLoadSummary(block: Block) {
  const wrapped = INVOKE_TOOL_NAMES.has(block.toolName ?? '');
  const name = wrapped ? invokeTarget(block.toolInput) : block.toolName;
  if (name?.replace(/^(?:builtin[-:]|mcp_)/, '') !== 'load_skills') return;

  const input = asPlainRecord(block.toolInput);
  const args = wrapped ? asPlainRecord(input?.args) : input;
  const result = unwrapTimelineOutputRecord(block.toolOutput);
  const ids = (value: unknown) => Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string' && !!id.trim())
    : [];
  const requested = ids(result?.requested_skill_ids ?? args?.skills);
  const missing = ids(result?.missing_skill_ids);
  const rejected = ids(result?.rejected_skill_ids);
  // The current host returns session-wide loaded_skill_ids, including skills
  // from earlier turns. Only legacy receipts lack both per-request lists.
  const ready = Array.isArray(result?.newly_loaded_skill_ids) || Array.isArray(result?.already_loaded_skill_ids)
    ? [...new Set([...ids(result?.newly_loaded_skill_ids), ...ids(result?.already_loaded_skill_ids)])]
    : ids(result?.loaded_skill_ids);
  const hasProblem = missing.length > 0 || rejected.length > 0;
  let problem: ToolReceipt | undefined;
  if (block.status === 'error' || result?.status === 'error' || (hasProblem && !ready.length)) {
    problem = { tone: 'error', label: 'timeline.tool.failed' };
  } else if (hasProblem) {
    problem = { tone: 'warning', label: 'timeline.tool.skillsPartial' };
  }
  return { requested, ready, missing, rejected, problem };
}

function SkillLoadDetails({ node, summary, durationMs }: {
  node: TimelineNodeData;
  summary: NonNullable<TimelineNodeData['skillLoad']>;
  durationMs?: number;
}) {
  const { t } = useTranslation(['chatV2', 'skills']);
  const [showTechnical, setShowTechnical] = useState(false);
  const detailsId = useId();
  const { requested, ready, missing, rejected, problem } = summary;
  const names = (ids: string[]) => ids.map(id => (
    <span key={id} className="min-w-0 [overflow-wrap:anywhere]">
      {getLocalizedSkillName(id, skillRegistry.get(id)?.name || t('timeline.tool.unknownSkill'), t)}
    </span>
  ));
  const technicalLabel = t('timeline.tool.technicalDetails');
  return (
    <div className="activity-timeline-tool-details min-w-0 space-y-1 text-foreground">
      {ready.length > 0 && problem?.tone !== 'error' && (
        <div className="flex flex-wrap items-baseline gap-x-2">
          {problem && <span className="text-muted-foreground">{t('timeline.tool.skillsReady')}</span>}
          {names(ready)}
        </div>
      )}
      {!ready.length && !missing.length && !rejected.length && (
        <div className="flex flex-wrap gap-x-2">{names(requested)}</div>
      )}
      {missing.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-muted-foreground">{t('timeline.tool.skillsMissing')}</span>
          {names(missing)}
        </div>
      )}
      {rejected.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-muted-foreground">{t('timeline.tool.skillsRejected')}</span>
          {names(rejected)}
        </div>
      )}
      <DsButton
        variant="ghost"
        size="sm"
        className="!min-h-11 !justify-start !px-0 text-muted-foreground hover:text-foreground"
        aria-expanded={showTechnical}
        aria-controls={detailsId}
        onClick={() => setShowTechnical(open => !open)}
      >
        <CaretRight size={12} aria-hidden="true" className={showTechnical ? 'rotate-90' : undefined} />
        {technicalLabel}
      </DsButton>
      {showTechnical && (
        <pre id={detailsId} role="region" aria-label={technicalLabel} tabIndex={0}
          className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/60 px-2 py-1.5 font-mono text-caption leading-snug text-muted-foreground">
          {JSON.stringify({
            toolName: node.toolName,
            toolInput: node.toolInput,
            durationMs,
            error: node.toolError,
            toolOutput: node.toolOutput,
          }, null, 2)}
          {node.block.content && '\n' + node.block.content}
        </pre>
      )}
    </div>
  );
}

const CARD_ACTIVITY_LABELS = new Map([
  ['chatanki_start', 'timeline.tool.createCards'],
  ['chatanki_run', 'timeline.tool.createCards'],
  ['chatanki_wait', 'timeline.tool.waitForCards'],
  ['chatanki_status', 'timeline.tool.cardProgress'],
  ['chatanki_add_cards', 'timeline.tool.addCards'],
  ['chatanki_list_templates', 'timeline.tool.cardTemplates'],
]);

function toolPresentation(node: TimelineNodeData, t: Parameters<typeof getReadableToolName>[1]) {
  const toolName = INVOKE_TOOL_NAMES.has(node.toolName ?? '')
    ? invokeTarget(node.toolInput) ?? (node.isPreparing ? preparingInvokeTarget(node.block.content ?? '') : undefined)
    : node.toolName;
  const short = toolName?.replace(/^builtin[-:]/, '') ?? '';
  if (node.skillLoad) {
    return {
      name: t('timeline.tool.studyTools', { ns: 'chatV2' }),
      visual: getToolVisual(toolName),
      successKey: node.skillLoad.ready.length ? 'timeline.tool.skillsReady' : 'timeline.tool.success',
    };
  }
  const label = toolName ? CARD_ACTIVITY_LABELS.get(short) : 'timeline.tool.request';
  return {
    name: label ? t(label, { ns: 'chatV2' }) : getReadableToolName(toolName ?? '', t, {
      providerName: getExternalToolProviderName(node.toolInput),
    }),
    visual: getToolVisual(toolName),
    successKey: short === 'chatanki_start' && unwrapTimelineOutputRecord(node.toolOutput)?.status === 'started'
      ? 'timeline.tool.started'
      : 'timeline.tool.success',
  };
}

function desktopDecisionLabel(toolName: string | undefined, output: unknown) {
  const result = unwrapTimelineOutputRecord(output);
  if (!result || !toolName?.startsWith('builtin-desktop_')) return null;
  const decision = result.desktopDecision;
  if (toolName === 'builtin-desktop_request_window' && decision === 'window_declined' && result.granted === false) {
    return 'desktop.declined';
  }
  if (result.dispatched === false &&
    (decision === 'desktop_takeover' || decision === 'desktop_stopped' || decision === 'desktop_revoked')) {
    return 'desktop.notDispatched';
  }
  return null;
}

const ToolNodeContentInner: React.FC<ToolNodeContentProps> = ({
  node,
  isFirst,
  isLast,
  isStreaming = false,
  pendingBlockingInteraction = null,
  sessionId = '',
}) => {
  const { t } = useTranslation(['chatV2', 'common']);
  const disclosureMotion = useDisclosureMotion();
  const contentId = useId();
  const normalizedToolShort = node.toolName?.replace(/^builtin[-:]/, '') ?? '';
  const isBrowserTool = isBrowserTimelineTool(node.toolName);
  const browserHandoff = useMemo(
    () => extractNodeBrowserHandoff(node, sessionId),
    [node, sessionId],
  );
  const isWaitingUser = Boolean(browserHandoff && !browserHandoff.handbackResumed);
  const browserScreenshot = useMemo(
    () =>
      extractBrowserScreenshotSummary(node.toolOutput, {
        forceScreenshotTool: normalizedToolShort === 'browser_screenshot',
      }),
    [node.toolOutput, normalizedToolShort],
  );
  const browserHeaderHint = useMemo(
    () => formatBrowserNodeHeaderHint(node, t),
    [node, t],
  );

  // Invocation arguments, stdout and debug payloads are opt-in. Failures and
  // handoffs render independently so they never require opening the payload.
  const [isExpanded, setIsExpanded] = useState(false);
  const toggleExpanded = useCallback(() => setIsExpanded((prev) => !prev), []);

  // Avoid showing orphan "preparing..." once streaming has ended or after session restore
  const isPreparing = node.isPreparing === true && isStreaming;
  // 🔧 P7修复：isRunning 需要同时满足 toolStatus='running' 和 isStreaming=true
  // 避免数据恢复后（activeBlockIds 为空）工具块错误显示加载状态
  const isRunning = node.toolStatus === 'running' && isStreaming;
  const desktopDecision = desktopDecisionLabel(node.toolName, node.toolOutput);
  const receipt = node.cardReceipt ?? node.skillLoad?.problem;
  const isError = (node.toolStatus === 'error' || receipt?.tone === 'error') && !isWaitingUser && !desktopDecision;
  const isSuccess = node.toolStatus === 'success' && !receipt && !desktopDecision;
  // The host appends a diagnostic after a translation key for the model.
  // Keep that diagnostic in the disclosure and localize the visible summary.
  const failure = node.toolError ?? (receipt?.detail?.startsWith('blocks.ankiCards.errors.')
    ? receipt.detail.split(': ', 1)[0] : receipt?.detail);
  const pendingApproval =
    pendingBlockingInteraction?.kind === 'tool_approval' &&
    !pendingBlockingInteraction.resolvedStatus &&
    (pendingBlockingInteraction.toolCallId === node.block.toolCallId ||
      (!node.block.toolCallId &&
        normalizedToolShort === 'skill_trust_request' &&
        pendingBlockingInteraction.toolName.replace(/^builtin[-:]/, '') === 'skill_trust_request'))
      ? pendingBlockingInteraction
      : null;
  const isInlineSkillTrustApproval = Boolean(
    pendingApproval && normalizedToolShort === 'skill_trust_request',
  );
  const isShellCommand = isShellTimelineTool(node.toolName);
  const shellDescriptor = useMemo(() => getShellCommandDescriptor({
    toolName: node.toolName,
    toolInput: node.toolInput,
    toolOutput: node.toolOutput,
    toolError: node.toolError,
    toolStatus: node.toolStatus,
    isPreparing,
    isRunning,
  }), [node.toolName, node.toolInput, node.toolOutput, node.toolError, node.toolStatus, isPreparing, isRunning]);

  const { name: displayToolName, visual: toolVisual, successKey } = useMemo(() => toolPresentation(node, t), [node, t]);
  const inputHint = node.toolInput?.path ?? node.toolInput?.filePath ?? node.toolInput?.file_path
    ?? node.toolInput?.query ?? node.toolInput?.pattern ?? node.toolInput?.label;
  // Keep the status, duration and disclosure together if the action needs its own line.
  const wrapAction = !shellDescriptor && !browserHeaderHint && typeof inputHint !== 'string';
  const ToolIcon = toolVisual.Icon;

  // 计算执行时间
  const durationMs = useMemo(() => {
    const block = node.block;
    if (block.startedAt && block.endedAt) {
      return block.endedAt - block.startedAt;
    }
    return undefined;
  }, [node.block]);

  // 获取状态文本
  const statusText = useMemo(() => {
    if (desktopDecision) return t(desktopDecision, { ns: 'chatV2' });
    if (pendingApproval) {
      return t('approval.awaitingApproval', { ns: 'chatV2' });
    }
    if (isWaitingUser) {
      return t('timeline.tool.waitingUser', { ns: 'chatV2' });
    }
    // 🆕 2026-01-16: preparing 状态显示“正在准备...”
    if (isPreparing) {
      return t('timeline.tool.preparing', { ns: 'chatV2' });
    }
    if (isRunning) {
      return t('timeline.tool.running', { ns: 'chatV2' });
    }
    if (receipt) {
      const label = t(receipt.label, { ns: 'chatV2', count: receipt.count });
      return receipt.batchProgress ? `${label} ${receipt.batchProgress}` : label;
    }
    if (isError) {
      return t('timeline.tool.failed', { ns: 'chatV2' });
    }
    if (isSuccess) {
      return t(successKey, { ns: 'chatV2' });
    }
    return t('timeline.tool.pending', { ns: 'chatV2' });
  }, [desktopDecision, pendingApproval, isWaitingUser, isPreparing, isRunning, isError, isSuccess, successKey, receipt, t]);

  const durationText = useMemo(() => {
    if ((!isSuccess && !receipt?.batchProgress) || durationMs === undefined) return '';
    return formatToolDurationShort(durationMs);
  }, [durationMs, isSuccess, receipt?.batchProgress]);

  // 🆕 F-P1：运行中的实时耗时（与 thinking 节点「正在思考 N 秒」同一心智）
  const liveRunningSeconds = useLiveDurationSeconds(
    node.block.startedAt,
    node.block.endedAt,
    isRunning,
  );

  // 获取状态图标 - 人机交接显示手掌，错误显示警示，成功显示轻量对勾
  const StatusIcon = useMemo(() => {
    if (isWaitingUser) return HandPalm;
    if (isError || receipt?.tone === 'warning') return WarningCircle;
    if (isSuccess) return CheckCircle;
    return null;
  }, [isWaitingUser, isError, isSuccess, receipt]);

  // 获取状态颜色
  const statusColor = useMemo(() => {
    if (shellDescriptor?.tone === 'error') return 'text-destructive';
    if (shellDescriptor?.tone === 'success') return 'text-success';
    if (isWaitingUser || receipt?.tone === 'warning') return 'text-warning';
    if (isPreparing) return 'text-primary';
    if (isRunning) return 'text-primary';
    if (isError) return 'text-destructive';
    if (isSuccess) return 'text-success';
    return 'text-muted-foreground';
  }, [shellDescriptor?.tone, isWaitingUser, isPreparing, isRunning, isError, isSuccess, receipt]);

  // 是否有详细信息可展开（运行中有流式内容时也可展开查看实时输出）
  const hasDetails = !isWaitingUser && (
    !!(node.toolInput && Object.keys(node.toolInput).length > 0) ||
    node.toolOutput !== undefined ||
    ((isShellCommand || !!node.skillLoad) && !!node.toolError) ||
    ((isPreparing || isRunning) && !!node.block.content)
  );

  return (
    <TimelineNode
      isFirst={isFirst}
      isLast={isLast}
      isActive={isRunning}
      isClickable={hasDetails}
      isExpanded={isExpanded}
      onToggle={toggleExpanded}
      contentId={contentId}
      icon={
        <MinDurationShineBadge active={isPreparing || isRunning} toolName={node.toolName}>
          <ToolActivitySweep active={isPreparing || isRunning}>
            <ToolIcon size={14} className={toolVisual.className} />
          </ToolActivitySweep>
        </MinDurationShineBadge>
      }
    >
      <div className="flex flex-col gap-1">
        {/* 工具头部 - 🔧 统一交互：文字区域也可以点击展开 */}
        <DsButton
          variant="ghost"
          size="sm"
          onClick={toggleExpanded}
          disabled={!hasDetails}
          aria-expanded={hasDetails ? isExpanded : undefined}
          aria-controls={hasDetails ? contentId : undefined}
          className={cn(
            'activity-timeline-tool-trigger activity-timeline-summary !justify-start !px-0 !py-0 !leading-7 max-w-full hover:!bg-transparent',
            wrapAction ? '!h-auto !min-h-7 flex-wrap !gap-y-0' : '!h-7 !min-h-0',
            node.skillLoad ? '!gap-x-1' : '!gap-x-1.5',
            // coarse 指针：视觉保持 28px 行高，伪元素纵向扩到 44px 命中区
            "[@media(pointer:coarse)]:relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:-inset-y-2 [@media(pointer:coarse)]:after:content-['']",
            isShellCommand ? 'w-full min-w-0' : 'w-fit min-w-0',
            'text-muted-foreground hover:text-foreground',
            'disabled:cursor-default disabled:hover:text-muted-foreground'
          )}
        >
          {shellDescriptor ? (
            <span className="flex h-7 min-w-0 items-center gap-1.5 text-muted-foreground">
              <Terminal size={13} className="shrink-0 text-muted-foreground" />
              <span className={cn('activity-timeline-tool-name shrink-0', statusColor)}>
                {shellCommandVerb(shellDescriptor, t)}
              </span>
              <code
                className="activity-timeline-tool-command min-w-0 truncate font-mono text-foreground"
                title={shellCommandPlaceholder(shellDescriptor, t)}
              >
                {shellCommandPlaceholder(shellDescriptor, t)}
              </code>
            </span>
          ) : (
            <ToolActivitySweep active={isPreparing || isRunning} className="activity-timeline-tool-name min-w-0">
              <span className={cn(
                'activity-timeline-tool-name text-muted-foreground',
                wrapAction ? 'line-clamp-2 whitespace-normal text-left [overflow-wrap:anywhere]' : 'block truncate',
              )}>
                {displayToolName}
              </span>
            </ToolActivitySweep>
          )}
          {!shellDescriptor && browserHeaderHint ? (
            <span
              data-testid="timeline-browser-node-summary"
              className="truncate font-mono text-xs text-muted-foreground/80"
              title={browserHeaderHint}
            >
              {browserHeaderHint}
            </span>
          ) : !shellDescriptor && typeof inputHint === 'string' ? (
            <span className="truncate font-mono text-xs text-muted-foreground/80">
              {inputHint}
            </span>
          ) : null}

          <span className={wrapAction ? 'inline-flex shrink-0 items-center gap-[inherit]' : 'contents'}>
            {!shellDescriptor && (isPreparing || isRunning) ? (
              <>
                <TextShimmer
                  className={cn('activity-timeline-status', statusColor)}
                  duration={1.5}
                  spread={3}
                >
                  {statusText}
                </TextShimmer>
                {isRunning && liveRunningSeconds > 0 && (
                  <span className="activity-timeline-status tabular-nums text-muted-foreground/70">
                    {liveRunningSeconds}s
                  </span>
                )}
              </>
            ) : !shellDescriptor ? (
              <>
                {StatusIcon && (
                  <StatusIcon
                    size={14}
                    className={cn('flex-shrink-0', statusColor)}
                  />
                )}
                <span className={cn('activity-timeline-status', statusColor)}>
                  {statusText}
                </span>
                {durationText && (
                  <span className={cn('activity-timeline-status text-muted-foreground/70', node.skillLoad && 'hidden sm:inline')}>
                    {durationText}
                  </span>
                )}
              </>
            ) : durationText ? (
              <span className="activity-timeline-status ml-auto shrink-0 text-muted-foreground/70">{durationText}</span>
            ) : isRunning && liveRunningSeconds > 0 ? (
              <span className="activity-timeline-status ml-auto shrink-0 tabular-nums text-muted-foreground/70">
                {liveRunningSeconds}s
              </span>
            ) : null}
            {hasDetails && !isShellCommand && (
              <CaretRight size={12} aria-hidden="true" className={cn('shrink-0 text-muted-foreground', isExpanded && 'rotate-90')} />
            )}
          </span>
        </DsButton>

        {/* 内联技能信任审批提示（批准/拒绝操作由输入框上方 BlockingApprovalBar 唯一承载，避免双处重复按钮） */}
        {isInlineSkillTrustApproval && pendingApproval && (
          <div
            data-testid="timeline-skill-trust-approval"
            className="mt-1 flex items-center gap-1.5 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs font-medium text-foreground"
          >
            <ShieldCheck size={14} className="shrink-0 text-warning" />
            <span>
              {getLocalizedApprovalDescription(
                pendingApproval.toolName,
                pendingApproval.arguments,
                pendingApproval.description,
                t,
              )}
            </span>
          </div>
        )}

        {/* 浏览器 waiting_user 原位交接卡片：绝不自动折叠收起，即使在 error 分支也直接呈现可操作卡片 */}
        {isWaitingUser && browserHandoff && (
          <BrowserHandoffCard
            data={browserHandoff}
            className="mt-1"
          />
        )}

        {isError && failure && !isShellCommand && !node.skillLoad && (
          <div className="flex items-start gap-1.5 p-2 rounded-md bg-destructive/10 border border-destructive/20">
            <WarningCircle size={12} className="text-destructive flex-shrink-0 mt-0.5" />
            <span className="min-w-0 text-destructive break-words">
              {formatChatAnkiError(failure, key => t(key, { ns: 'chatV2' }))}
            </span>
          </div>
        )}

        {/* 展开的详细信息 */}
        <AnimatePresence initial={false}>
          {isExpanded && hasDetails && (
            <motion.div
              {...disclosureMotion}
              id={contentId}
              role="region"
              aria-label={t('timeline.tool.contentLabel', { ns: 'chatV2' })}
              className="overflow-hidden"
            >
              {node.skillLoad ? (
                <SkillLoadDetails node={node} summary={node.skillLoad} durationMs={durationMs} />
              ) : isShellCommand ? (
                <div className="activity-timeline-tool-details pb-1 pt-1">
                  <ShellCommandTimelineView
                    toolName={node.toolName}
                    toolInput={node.toolInput}
                    toolOutput={node.toolOutput}
                    toolError={node.toolError}
                    toolStatus={node.toolStatus}
                    isPreparing={isPreparing}
                    isRunning={isRunning}
                  />
                </div>
              ) : (
                <div className="activity-timeline-tool-details space-y-2">
                  {/* 输入参数 */}
                  {node.toolInput && Object.keys(node.toolInput).length > 0 && (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1 text-muted-foreground">
                        <CaretRight size={12} />
                        <span>{t('timeline.tool.input', { ns: 'chatV2' })}</span>
                      </div>
                      <div className="pl-4 space-y-0.5">
                        {Object.entries(node.toolInput).slice(0, 5).map(([key, value]) => (
                          <div key={key} className="flex gap-1.5">
                            <span className="text-warning font-medium">
                              {key}:
                            </span>
                            <span className="text-muted-foreground truncate max-w-[200px]">
                              {formatParamPreview(value)}
                            </span>
                          </div>
                        ))}
                        {Object.keys(node.toolInput).length > 5 && (
                          <span className="text-muted-foreground/60">
                            {t('timeline.tool.moreParams', { count: Object.keys(node.toolInput).length - 5, ns: 'chatV2' })}
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* The same stream holds arguments during preparation and live output during execution. */}
                  {(isPreparing || isRunning) && node.block.content && (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <PulseDot className="h-1.5 w-1.5 text-primary" />
                        <TextShimmer duration={1.5} spread={3}>
                          {t(isPreparing ? 'timeline.tool.input' : 'timeline.tool.liveOutput', { ns: 'chatV2' })}
                        </TextShimmer>
                      </div>
                      <pre tabIndex={0} className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/60 px-2 py-1.5 font-mono text-caption leading-snug text-muted-foreground">
                        {node.block.content}
                      </pre>
                    </div>
                  )}

                  {/* 输出结果摘要 */}
                  {(isSuccess || receipt || browserScreenshot || browserHandoff?.handbackResumed) && node.toolOutput !== undefined && (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1 text-muted-foreground">
                        <CaretRight size={12} />
                        <span>{t('timeline.tool.output', { ns: 'chatV2' })}</span>
                      </div>
                      <div className="pl-4 text-muted-foreground">
                        {receipt?.conflict && (
                          <p>{t('timeline.tool.cardConflictDetail', { ns: 'chatV2' })}</p>
                        )}
                        {receipt?.previewFailed && (
                          <p>{t('timeline.tool.cardPreviewNotUpdated', { ns: 'chatV2' })}</p>
                        )}
                        {receipt?.detail && (
                          <p className="break-words">{formatChatAnkiError(receipt.detail, key => t(key, { ns: 'chatV2' }))}</p>
                        )}
                        {browserScreenshot ? (
                          <BrowserScreenshotSummary data={browserScreenshot} />
                        ) : browserHandoff?.handbackResumed ? (
                          <BrowserHandoffCard data={browserHandoff} />
                        ) : isTemplateVisualOutput(node.toolOutput) ? (
                          <TemplateToolOutput output={node.toolOutput} />
                        ) : (
                          <ToolOutputSummary
                            output={node.toolOutput}
                            forceScreenshotTool={normalizedToolShort === 'browser_screenshot'}
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </TimelineNode>
  );
};
/** 🚀 节点级 memo（同 ThinkingNodeContent）：block 引用未变 + 流式态未变即跳过重渲染 */
const ToolNodeContent = React.memo(
  ToolNodeContentInner,
  (prev, next) =>
    prev.node.block === next.node.block &&
    prev.isFirst === next.isFirst &&
    prev.isLast === next.isLast &&
    prev.isStreaming === next.isStreaming &&
    prev.pendingBlockingInteraction === next.pendingBlockingInteraction &&
    prev.sessionId === next.sessionId
);

interface ToolGroupNodeContentProps {
  node: TimelineNodeData;
  isFirst: boolean;
  isLast: boolean;
  isStreaming: boolean;
}

const EMPTY_TIMELINE_TOOL_NODES: TimelineNodeData[] = [];

const ToolGroupNodeContent: React.FC<ToolGroupNodeContentProps> = ({ node, isFirst, isLast, isStreaming }) => {
  const { t } = useTranslation('chatV2');
  const disclosureMotion = useDisclosureMotion();
  const contentId = useId();
  const toolNodes = node.toolNodes ?? EMPTY_TIMELINE_TOOL_NODES;
  const isBrowserGroup = Boolean(
    node.isBrowserGroup
    || (toolNodes.length > 0 && toolNodes.every((toolNode) => isBrowserTimelineTool(toolNode.toolName))),
  );
  const isActive = toolNodes.some((toolNode) =>
    (toolNode.isPreparing || toolNode.toolStatus === 'running') && isStreaming,
  );
  const hasError = toolNodes.some((toolNode) => toolNode.toolStatus === 'error' && !desktopDecisionLabel(toolNode.toolName, toolNode.toolOutput));
  const [isExpanded, setIsExpanded] = useState(() => (isBrowserGroup ? hasError : (isActive || hasError)));
  const [expandedShellId, setExpandedShellId] = useState<string | null>(null);
  const isManuallyControlled = useRef(false);

  useEffect(() => {
    if (isManuallyControlled.current) return;
    if (isBrowserGroup) {
      if (hasError) {
        setIsExpanded(true);
      } else if (shouldAutoCollapseTimelineOnComplete(hasError, isManuallyControlled.current)) {
        setIsExpanded(false);
      }
      return;
    }
    if (isActive || hasError) {
      setIsExpanded(true);
    } else if (shouldAutoCollapseTimelineOnComplete(hasError, isManuallyControlled.current)) {
      setIsExpanded(false);
    }
  }, [isActive, hasError, isBrowserGroup]);

  const browserDigestEntries = useMemo(
    () =>
      isBrowserGroup
        ? toolNodes
            .map((toolNode) => summarizeBrowserToolBlock(toolNode.block))
            .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        : [],
    [isBrowserGroup, toolNodes],
  );

  const summary = t('timeline.tool.groupSummary', { count: toolNodes.length });
  const turnActivitySummary = useMemo(() => {
    const activityItems: LiveActivityItem[] = toolNodes.map((toolNode) => ({
      id: toolNode.id,
      kind: 'tool',
      toolName: toolNode.toolName,
      status: toolNode.toolStatus,
      startedAtMs: toolNode.block.startedAt,
      endedAtMs: toolNode.block.endedAt,
      input: toolNode.toolInput,
    }));
    return summarizeTurnActivity(activityItems);
  }, [toolNodes]);
  const groupStatus = isActive
    ? t('timeline.tool.running')
    : hasError
      ? t('timeline.tool.failed')
      : t('timeline.tool.success');

  return (
    <TimelineNode
      isFirst={isFirst}
      isLast={isLast}
      isActive={isActive}
      isExpanded={isExpanded}
      contentId={contentId}
      icon={
        <ToolActivitySweep active={isActive}>
          {isBrowserGroup ? (
            <Globe size={14} className="text-muted-foreground" />
          ) : (
            <SquaresFour size={14} className="text-muted-foreground" />
          )}
        </ToolActivitySweep>
      }
    >
      {isBrowserGroup ? (
        <BrowserStepMicroCard
          entries={browserDigestEntries}
          status={isActive ? 'running' : hasError ? 'error' : 'success'}
          isExpanded={isExpanded}
          contentId={contentId}
          onToggleExpand={() => {
            isManuallyControlled.current = true;
            setIsExpanded((value) => !value);
          }}
        />
      ) : (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => {
            isManuallyControlled.current = true;
            setIsExpanded((value) => !value);
          }}
          aria-expanded={isExpanded}
          aria-controls={contentId}
          className="activity-timeline-tool-trigger activity-timeline-summary !h-7 !min-h-0 !justify-start !gap-1.5 !px-0 !py-0 !leading-7 text-muted-foreground hover:!bg-transparent hover:text-foreground [@media(pointer:coarse)]:relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:-inset-y-2 [@media(pointer:coarse)]:after:content-['']"
        >
          <ToolActivitySweep active={isActive} className="activity-timeline-tool-name min-w-0">
            <span className="activity-timeline-tool-name truncate">{summary}</span>
          </ToolActivitySweep>
          {!isActive && turnActivitySummary.summaryText && (
            <span
              data-testid="timeline-turn-activity-summary"
              className="activity-timeline-status truncate font-mono tabular-nums text-muted-foreground/70"
            >
              {formatTurnActivitySummary(turnActivitySummary, t)}
            </span>
          )}
          <span className="activity-timeline-status text-muted-foreground/70">{groupStatus}</span>
          <CaretRight size={12} className={cn('transition-transform', isExpanded && 'rotate-90')} aria-hidden="true" />
        </DsButton>
      )}

      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            {...disclosureMotion}
            id={contentId}
            role="region"
            aria-label={summary}
            className="overflow-hidden"
          >
            <div className="activity-timeline-tool-details space-y-2 pt-2 text-muted-foreground">
              <BlockLineCollapsible
                isExpanded={isExpanded}
                onCollapse={() => {
                  isManuallyControlled.current = true;
                  setIsExpanded(false);
                }}
                className="-ms-[26px] ps-[26px]"
              >
                <div className="space-y-2">
              {toolNodes.map((toolNode) => {
                const { name: toolLabel, visual, successKey } = toolPresentation(toolNode, t);
                const ToolIcon = visual.Icon;
                const isToolActive = (toolNode.isPreparing || toolNode.toolStatus === 'running') && isStreaming;
                const shellDescriptor = getShellCommandDescriptor({
                  toolName: toolNode.toolName,
                  toolInput: toolNode.toolInput,
                  toolOutput: toolNode.toolOutput,
                  toolError: toolNode.toolError,
                  toolStatus: toolNode.toolStatus,
                  isPreparing: toolNode.isPreparing,
                  isRunning: isToolActive,
                });
                const decision = desktopDecisionLabel(toolNode.toolName, toolNode.toolOutput);
                const toolStatus = decision ? t(decision) : isToolActive
                  ? t(toolNode.isPreparing ? 'timeline.tool.preparing' : 'timeline.tool.running')
                  : toolNode.toolStatus === 'error'
                    ? t('timeline.tool.failed')
                    : t(successKey);

                if (shellDescriptor) {
                  const isShellExpanded = expandedShellId === toolNode.id;
                  const durationMs = toolNode.block.startedAt && toolNode.block.endedAt
                    ? toolNode.block.endedAt - toolNode.block.startedAt
                    : undefined;

                  return (
                    <div key={toolNode.id}>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        onClick={() => setExpandedShellId(isShellExpanded ? null : toolNode.id)}
                        aria-expanded={isShellExpanded}
                        className="activity-timeline-tool-trigger !grid !h-7 !min-h-0 w-full grid-cols-[16px_minmax(0,1fr)_auto] !items-center !justify-start !gap-1.5 !px-0 !py-0 hover:!bg-transparent"
                      >
                        <ToolActivitySweep active={isToolActive} className="h-4 w-4 items-center justify-center">
                          <ToolIcon size={13} className="text-muted-foreground" />
                        </ToolActivitySweep>
                        <span className="flex min-w-0 items-center gap-1.5 text-left">
                          <span className={cn(
                            'activity-timeline-tool-name shrink-0',
                            shellDescriptor.tone === 'running' && 'text-primary',
                            shellDescriptor.tone === 'success' && 'text-success',
                            shellDescriptor.tone === 'error' && 'text-destructive',
                          )}>
                            {shellCommandVerb(shellDescriptor, t)}
                          </span>
                          <code
                            className="activity-timeline-tool-command min-w-0 truncate font-mono text-foreground"
                            title={shellCommandPlaceholder(shellDescriptor, t)}
                          >
                            {shellCommandPlaceholder(shellDescriptor, t)}
                          </code>
                        </span>
                        {durationMs !== undefined && toolNode.toolStatus === 'success' && (
                          <span className="activity-timeline-status shrink-0 text-muted-foreground/70">
                            {formatToolDurationShort(durationMs)}
                          </span>
                        )}
                      </DsButton>
                      <AnimatePresence initial={false}>
                        {isShellExpanded && (
                          <motion.div {...disclosureMotion} className="overflow-hidden pb-1 pt-1 pl-[22px]">
                            <ShellCommandTimelineView
                              toolName={toolNode.toolName}
                              toolInput={toolNode.toolInput}
                              toolOutput={toolNode.toolOutput}
                              toolError={toolNode.toolError}
                              toolStatus={toolNode.toolStatus}
                              isPreparing={toolNode.isPreparing}
                              isRunning={isToolActive}
                            />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  );
                }

                const stepShortName = toolNode.toolName?.replace(/^builtin[-:]/, '') ?? '';
                const stepBrowserHint = formatBrowserNodeHeaderHint(toolNode, t);
                const stepScreenshot = extractBrowserScreenshotSummary(toolNode.toolOutput, {
                  forceScreenshotTool: stepShortName === 'browser_screenshot',
                });

                return (
                  <div key={toolNode.id} className="space-y-1.5">
                    <div className="grid min-w-0 grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-1.5">
                      <ToolActivitySweep active={isToolActive} className="h-4 w-4 items-center justify-center">
                        <ToolIcon size={13} className="text-muted-foreground" />
                      </ToolActivitySweep>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <ToolActivitySweep active={isToolActive} className="activity-timeline-tool-name min-w-0">
                          <span className="activity-timeline-tool-name line-clamp-2 whitespace-normal [overflow-wrap:anywhere]">
                            {toolLabel}
                          </span>
                        </ToolActivitySweep>
                        {stepBrowserHint && (
                          <span
                            className="min-w-0 truncate font-mono text-caption text-muted-foreground/80"
                            title={stepBrowserHint}
                          >
                            {stepBrowserHint}
                          </span>
                        )}
                      </div>
                      <span className="activity-timeline-status shrink-0 text-muted-foreground/70">{toolStatus}</span>
                    </div>
                    {stepScreenshot && (
                      <div className="pl-[22px]">
                        <BrowserScreenshotSummary data={stepScreenshot} />
                      </div>
                    )}
                    {!decision && toolNode.toolStatus === 'error' && toolNode.toolError && (
                      <div
                        data-testid="timeline-grouped-tool-error"
                        className="pl-[22px] text-caption leading-snug text-destructive"
                      >
                        {toolNode.toolError}
                      </div>
                    )}
                  </div>
                );
              })}
                </div>
              </BlockLineCollapsible>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </TimelineNode>
  );
};

// ============================================================================
// TodoList 聚合节点渲染组件
// ============================================================================

interface TodoListNodeContentProps {
  node: TimelineNodeData;
  isFirst: boolean;
  isLast: boolean;
}

/**
 * TodoListNodeContent - TODO 列表节点
 *
 * 🔧 P7: 默认折叠，折叠时显示本次变更的 diff
 */
const TodoListNodeContentInner: React.FC<TodoListNodeContentProps> = ({ node, isFirst, isLast }) => {
  const steps = node.todoSteps || [];

  if (steps.length === 0) {
    return null;
  }

  // 🆕 P7: 判断是否正在运行（running 时展开）
  const isRunning = steps.some(s => s.status === 'running');

  return (
    <TimelineNode
      isFirst={isFirst}
      isLast={isLast}
      isActive={isRunning}
    >
      <TodoListPanel
        title={node.todoTitle}
        steps={steps}
        isAllDone={node.todoIsAllDone}
        message={node.todoMessage}
        defaultExpanded={isRunning} // 运行中展开，否则折叠
        changedStepId={node.todoChangedStepId}
        toolName={node.todoToolName}
      />
    </TimelineNode>
  );
};

/** 🚀 节点级 memo（同 ThinkingNodeContent） */
const TodoListNodeContent = React.memo(
  TodoListNodeContentInner,
  (prev, next) =>
    prev.node.block === next.node.block &&
    prev.isFirst === next.isFirst &&
    prev.isLast === next.isLast
);

// ============================================================================
// 工具限制节点渲染组件
// ============================================================================

interface ToolLimitNodeContentProps {
  node: TimelineNodeData;
  isFirst: boolean;
  isLast: boolean;
  /** 🔧 继续执行回调 */
  onContinue?: () => void;
}

const ToolLimitNodeContentInner: React.FC<ToolLimitNodeContentProps> = ({ isFirst, isLast, onContinue }) => {
  const { t } = useTranslation('chatV2');
  // 竞态修复：添加本地防抖 + 触发成功后立即隐藏，避免历史消息流残留死按钮
  const [isContinuing, setIsContinuing] = useState(false);
  const [hasContinued, setHasContinued] = useState(false);

  const handleContinue = useCallback(async () => {
    if (isContinuing || hasContinued || !onContinue) return;
    setIsContinuing(true);
    try {
      await onContinue();
      setHasContinued(true);
    } catch {
      // 错误由上层 handleContinue 处理
    } finally {
      setIsContinuing(false);
    }
  }, [hasContinued, isContinuing, onContinue]);

  return (
    <TimelineNode
      isFirst={isFirst}
      isLast={isLast}
      isActive={false}
    >
      <div className="flex flex-col gap-2">
        {/* 限制提示 */}
        <div
          className={cn(
            'inline-flex items-center gap-1.5',
            'text-warning'
          )}
        >
          <Warning size={14} className="flex-shrink-0" />
          <span className="font-medium">
            {t('timeline.limit.reached')}
          </span>
        </div>

        {/* 继续按钮（仅未恢复且无底部接管条时渲染单一入口） */}
        {onContinue && !hasContinued && (
          <DsButton
            variant="outline"
            size="sm"
            onClick={handleContinue}
            disabled={isContinuing}
            className="border-primary/20 bg-primary/10 text-primary hover:border-primary/30 hover:bg-primary/20 lg:h-7"
          >
            {isContinuing ? (
              <CircleNotch size={14} className="flex-shrink-0 animate-spin" />
            ) : (
              <CaretRight size={14} className="flex-shrink-0" />
            )}
            {/* 复用已存在的 tool_limit.continuing key（timeline.limit 下无此 key，避免英文环境回退中文） */}
            <span>{isContinuing ? t('tool_limit.continuing') : t('timeline.limit.continue')}</span>
          </DsButton>
        )}
      </div>
    </TimelineNode>
  );
};

/** 🚀 节点级 memo（同 ThinkingNodeContent）；额外比较 onContinue 回调 */
const ToolLimitNodeContent = React.memo(
  ToolLimitNodeContentInner,
  (prev, next) =>
    prev.node.block === next.node.block &&
    prev.isFirst === next.isFirst &&
    prev.isLast === next.isLast &&
    prev.onContinue === next.onContinue
);

// ============================================================================
// 主组件
// ============================================================================

export const ActivityTimeline: React.FC<ActivityTimelineProps> = ({
  blocks,
  isStreaming = false,
  className,
  onContinue,
  onOpenNote,
  pendingBlockingInteraction = null,
  sessionId = '',
}) => {
  const { t } = useTranslation('chatV2');
  const [isWindowExpandedAll, setIsWindowExpandedAll] = useState(false);
  const [isTimelineCollapsed, setIsTimelineCollapsed] = useState(false);
  const prevIsStreamingRef = useRef(isStreaming);
  const turnAnchorId = blocks[0]?.messageId || blocks[0]?.id;
  const prevTurnAnchorIdRef = useRef<string | undefined>(turnAnchorId);

  const hasTimelineError = useMemo(
    () => blocks.some((block) => !desktopDecisionLabel(block.toolName, block.toolOutput) && (block.status === 'error' || Boolean(block.error))),
    [blocks]
  );

  // 将 blocks 转换为时间线节点
  // 🔧 P7修复：传入 isStreaming 参数，确保恢复数据后不会错误显示加载状态
  const nodes = useMemo(
    () => blocksToTimelineNodes(blocks, t, isStreaming),
    [blocks, t, isStreaming]
  );

  const hasWaitingUserHandoff = useMemo(
    () => nodes.some((node) => isBrowserWaitingUserNode(node)),
    [nodes],
  );

  useEffect(() => {
    const startedNewStream = !prevIsStreamingRef.current && isStreaming;
    const switchedTurn = prevTurnAnchorIdRef.current !== turnAnchorId;
    prevIsStreamingRef.current = isStreaming;
    prevTurnAnchorIdRef.current = turnAnchorId;

    if (switchedTurn || hasWaitingUserHandoff) {
      setIsTimelineCollapsed(false);
    }

    if (startedNewStream || switchedTurn || nodes.length <= LIVE_ACTIVITY_VISIBLE_ROWS) {
      setIsWindowExpandedAll(false);
    }
  }, [hasWaitingUserHandoff, isStreaming, nodes.length, turnAnchorId]);

  const windowSlice = useMemo(() => {
    const items = nodes.map((node) => toLiveActivityItem(node));
    const shouldCollapseWindow =
      isStreaming && !isWindowExpandedAll && nodes.length > LIVE_ACTIVITY_VISIBLE_ROWS;
    return sliceLiveActivityWindow(items, shouldCollapseWindow, LIVE_ACTIVITY_VISIBLE_ROWS);
  }, [nodes, isStreaming, isWindowExpandedAll]);

  const displayedNodes = useMemo(() => {
    if (isStreaming && !isWindowExpandedAll && nodes.length > LIVE_ACTIVITY_VISIBLE_ROWS) {
      return [...windowSlice.hoistedInteractiveItems, ...windowSlice.visibleRows].map(
        (item) => item.node,
      );
    }
    return nodes;
  }, [nodes, isStreaming, isWindowExpandedAll, windowSlice]);

  // 无节点时不渲染
  if (nodes.length === 0) {
    return null;
  }

  const shouldApplyWindowFloor =
    !isTimelineCollapsed &&
    isStreaming &&
    windowSlice.hiddenCount > 0 &&
    !isWindowExpandedAll &&
    windowSlice.minFloorPx > 0;

  return (
    <div
      data-testid="activity-timeline"
      className={cn('activity-timeline', 'relative', className)}
      style={shouldApplyWindowFloor ? { minHeight: `${windowSlice.minFloorPx}px` } : undefined}
    >
      {isTimelineCollapsed ? (
        <DsButton
          variant="ghost"
          size="sm"
          data-testid="activity-timeline-expand"
          onClick={() => setIsTimelineCollapsed(false)}
          className="!h-6 !gap-1.5 rounded-md border border-border/35 bg-muted/20 !px-2 !py-0.5 font-mono text-xs tabular-nums text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
        >
          <span>{t('timeline.collapsedSteps', { count: nodes.length })}</span>
        </DsButton>
      ) : (
        <>
          <span
            role="button"
            tabIndex={0}
            data-testid="activity-block-line-collapse"
            aria-label={t('timeline.blockLine.collapse')}
            onClick={(event) => {
              event.stopPropagation();
              setIsTimelineCollapsed(true);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                setIsTimelineCollapsed(true);
              }
            }}
            className="group/blockline absolute left-1 top-0 bottom-0 z-0 flex w-3 cursor-pointer items-stretch justify-center bg-transparent outline-none"
          >
            <span
              aria-hidden="true"
              className="h-full w-px border-l border-border/35 bg-border/35 transition-colors duration-150 group-hover/blockline:border-primary/50 group-hover/blockline:bg-primary/50 group-focus-visible/blockline:border-primary/50 group-focus-visible/blockline:bg-primary/50"
            />
          </span>

          {windowSlice.hiddenCount > 0 && (
            <DsButton
              variant="ghost"
              size="sm"
              data-testid="activity-window-expand-all"
              onClick={() => setIsWindowExpandedAll(true)}
              className="mb-1.5 !h-6 !gap-1.5 rounded-md border border-border/35 bg-muted/30 !px-2 !py-0.5 font-mono text-xs tabular-nums text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              <span>{t('timeline.windowHiddenSteps', { count: windowSlice.hiddenCount })}</span>
            </DsButton>
          )}

          {displayedNodes.map((node, idx) => {
            const isFirst = idx === 0;
            const isLast = idx === displayedNodes.length - 1;

            if (node.type === 'thinking') {
              return (
                <ThinkingNodeContent
                  key={node.id}
                  node={node}
                  isFirst={isFirst}
                  isLast={isLast}
                  hasTimelineError={hasTimelineError}
                />
              );
            } else if (node.type === 'toolGroup') {
              return (
                <ToolGroupNodeContent
                  key={node.id}
                  node={node}
                  isFirst={isFirst}
                  isLast={isLast}
                  isStreaming={isStreaming}
                />
              );
            } else if (node.type === 'tool') {
              // 🆕 F-P0：attempt_completion 成功后在时间线主路径渲染完成卡片
              // （此前 CompletionCard 仅在 BlockRenderer 路径可达，mcp_tool 进时间线后不可见）
              if (isAttemptCompletionTool(node.toolName) && node.toolStatus === 'success') {
                return (
                  <TimelineNode
                    key={node.id}
                    isFirst={isFirst}
                    isLast={isLast}
                    icon={<CheckCircle size={15} weight="fill" className="text-success" />}
                  >
                    <CompletionCard
                      variant="inline"
                      data={extractCompletionData(node.toolInput, node.toolOutput)}
                      className="mb-1"
                    />
                  </TimelineNode>
                );
              }
              // 🆕 笔记工具使用专用预览组件（F-P2：包进 TimelineNode，保持左轨连续）
              if (isNoteTool(node.toolName)) {
                return (
                  <TimelineNode
                    key={node.id}
                    isFirst={isFirst}
                    isLast={isLast}
                    isActive={node.toolStatus === 'running' && isStreaming}
                  >
                    <NoteToolPreview
                      toolName={node.toolName || ''}
                      status={(node.toolStatus || 'pending') as 'pending' | 'running' | 'success' | 'error'}
                      isStreaming={isStreaming}
                      input={node.toolInput}
                      output={node.toolOutput as NoteToolPreviewProps['output']}
                      error={node.toolError}
                      durationMs={node.block.endedAt && node.block.startedAt ? node.block.endedAt - node.block.startedAt : undefined}
                      noteId={(
                        // 优先从 output 中提取（note_create 返回的 noteId）
                        (node.toolOutput as Record<string, unknown> | undefined)?.note_id ||
                        (node.toolOutput as Record<string, unknown> | undefined)?.noteId ||
                        (node.toolOutput as Record<string, unknown> | undefined)?.id ||
                        // 回退到 input 中的 noteId（note_read/append/replace/set 等）
                        node.toolInput?.noteId ||
                        node.toolInput?.note_id
                      ) as string | undefined}
                      onOpenNote={onOpenNote}
                      className="mb-1"
                    />
                  </TimelineNode>
                );
              }
              return (
                <ToolNodeContent
                  key={node.id}
                  node={node}
                  isFirst={isFirst}
                  isLast={isLast}
                  isStreaming={isStreaming}
                  pendingBlockingInteraction={pendingBlockingInteraction}
                  sessionId={sessionId}
                />
              );
            } else if (node.type === 'todoList') {
              // 🆕 TodoList 聚合节点
              return (
                <TodoListNodeContent
                  key={node.id}
                  node={node}
                  isFirst={isFirst}
                  isLast={isLast}
                />
              );
            } else if (node.type === 'limit') {
              // 工具递归限制节点：
              // 1. 当输入栏 BlockingToolLimitBar 正在接管同一 blockId 时不重复渲染第二个「继续执行」按钮；
              // 2. 流式恢复中或后续已有新节点时（非末项）视为已恢复，立刻隐藏按钮不留在历史流里。
              const handledByBlockingBar =
                pendingBlockingInteraction?.kind === 'tool_limit' &&
                pendingBlockingInteraction.blockId === node.block.id;
              const canShowInlineContinue = !handledByBlockingBar && !isStreaming && isLast;
              return (
                <ToolLimitNodeContent
                  key={node.id}
                  node={node}
                  isFirst={isFirst}
                  isLast={isLast}
                  onContinue={canShowInlineContinue ? onContinue : undefined}
                />
              );
            } else if (node.type === 'askUser') {
              // 🆕 用户提问节点：直接渲染完整卡片（不走 TimelineNode 包裹）
              const AskUserPlugin = blockRegistry.get('ask_user');
              if (AskUserPlugin) {
                const AskUserComponent = AskUserPlugin.component;
                return (
                  <TimelineNode
                    key={node.id}
                    isFirst={isFirst}
                    isLast={isLast}
                    isActive={node.block.status === 'running'}
                  >
                    <AskUserComponent block={node.block} />
                  </TimelineNode>
                );
              }
              const fallbackQuestion =
                node.block.content ||
                (typeof node.block.toolInput?.question === 'string' ? node.block.toolInput.question : '') ||
                (typeof node.block.toolInput?.prompt === 'string' ? node.block.toolInput.prompt : '') ||
                node.block.toolName ||
                '等待用户响应';
              return (
                <TimelineNode
                  key={node.id}
                  isFirst={isFirst}
                  isLast={isLast}
                  isActive={node.block.status === 'running'}
                >
                  <div
                    data-testid={`timeline-ask-user-${node.id}`}
                    className="rounded border border-border/35 bg-muted/20 px-2.5 py-1.5 text-xs text-foreground"
                  >
                    {fallbackQuestion}
                  </div>
                </TimelineNode>
              );
            } else {
              // 未知类型，不渲染
              return null;
            }
          })}
        </>
      )}
    </div>
  );
};

export default ActivityTimeline;

// ============================================================================
// 响应式订阅版本 - ActivityTimelineWithStore
// ============================================================================

/**
 * ActivityTimelineWithStore Props
 *
 * 🔧 P0修复：解决 thinking 块状态更新后 UI 不刷新的问题
 * 通过订阅 Store 中的 blocks 变化，实现响应式更新
 */
export interface ActivityTimelineWithStoreProps {
  /** Store 实例 */
  store: StoreApi<ChatStore>;
  /** 要渲染的块 ID 列表 */
  blockIds: string[];
  /** 自定义类名 */
  className?: string;
  /** 🔧 继续执行回调（工具限制节点使用） */
  onContinue?: () => void;
  /** 🆕 打开笔记回调（笔记工具预览使用） */
  onOpenNote?: (noteId: string) => void;
  /** 🆕 当前会话挂起的阻塞审批请求（用于内联渲染 skill_trust_request 等等待审批卡片） */
  pendingBlockingInteraction?: BlockingInteraction | null;
  /** 🆕 当前会话 ID（内联工具审批回执使用） */
  sessionId?: string;
}

/**
 * 响应式 ActivityTimeline 组件
 *
 * 🔧 P0修复：与 BlockRendererWithStore 类似，通过订阅 Store 实现响应式更新
 *
 * 问题背景：
 * - 原 ActivityTimeline 通过 store.getState().blocks.get(id) 即时获取块数据
 * - 当块状态从 'running' 变为 'success' 时，组件不会自动重新渲染
 * - 导致 thinking 块结束后仍然显示 "思考中..." 和加载动画
 *
 * 解决方案：
 * - 订阅 Store 中指定 blockIds 对应块的变化
 * - 使用 shallow 比较优化性能，避免不必要的重渲染
 */
export const ActivityTimelineWithStore: React.FC<ActivityTimelineWithStoreProps> = ({
  store,
  blockIds,
  className,
  onContinue,
  onOpenNote,
}) => {
  // 🚀 长会话性能：改用 useBlocksByIds（零分配身份快路径 + 稳定 id 引用折叠），
  // 替换原先每次 flush 都 map/filter 重建数组的内联 selector（参考 useMessageBlocks 模式）
  const blocks = useBlocksByIds(store, blockIds);

  // 🔧 P0修复：使用稳定的选择器订阅 isStreaming 状态
  const isStreamingSelector = useCallback(
    (s: ChatStore) => blockIds.some((id) => s.activeBlockIds.has(id)),
    [blockIds]
  );
  const isStreaming = useStore(store, isStreamingSelector);
  const pendingBlockingInteraction = useStore(
    store,
    useCallback((s: ChatStore) => s.pendingBlockingInteraction ?? null, [])
  );
  const sessionId = useStore(
    store,
    useCallback((s: ChatStore) => s.sessionId ?? '', [])
  );

  // 无块时不渲染
  if (blocks.length === 0) {
    return null;
  }

  return (
    <ActivityTimeline
      blocks={blocks}
      isStreaming={isStreaming}
      className={className}
      onContinue={onContinue}
      onOpenNote={onOpenNote}
      pendingBlockingInteraction={pendingBlockingInteraction}
      sessionId={sessionId}
    />
  );
};

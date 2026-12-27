/**
 * MessageItem 派生数据纯函数集
 *
 * 从 MessageItem.tsx 抽出的无副作用逻辑：
 * - Token 用量聚合（多变体）
 * - 共享上下文来源判断
 * - 消息文本 / 笔记标题提取
 * - 助手消息块的分段（时间线段 vs 内容段）
 *
 * 保持纯函数形态，便于单测与复用（MessageItem / ParallelVariantView）。
 */

import type { Block, TokenUsage } from '../../core/types';
import type { BlockSegmentMeta } from '../../hooks/useChatStore';
import { isTimelineBlockType } from '../ActivityTimeline';
import { isVisibleTimelineBlock } from '../ActivityTimeline/types';
import i18n from 'i18next';

// ============================================================================
// Token 用量聚合
// ============================================================================

/**
 * 聚合多个变体的 Token 使用统计
 * @param variants 变体列表
 * @returns 聚合后的 TokenUsage 或 undefined
 */
export function aggregateVariantUsage(
  variants: { usage?: TokenUsage }[]
): TokenUsage | undefined {
  const usages = variants.map((v) => v.usage).filter((u): u is TokenUsage => !!u);
  if (usages.length === 0) return undefined;

  return {
    promptTokens: usages.reduce((sum, u) => sum + u.promptTokens, 0),
    completionTokens: usages.reduce((sum, u) => sum + u.completionTokens, 0),
    totalTokens: usages.reduce((sum, u) => sum + u.totalTokens, 0),
    reasoningTokens: usages.some((u) => u.reasoningTokens !== undefined)
      ? usages.reduce((sum, u) => sum + (u.reasoningTokens ?? 0), 0)
      : undefined,
    cachedTokens: usages.some((u) => u.cachedTokens !== undefined)
      ? usages.reduce((sum, u) => sum + (u.cachedTokens ?? 0), 0)
      : undefined,
    cacheWriteTokens: usages.some((u) => u.cacheWriteTokens !== undefined)
      ? usages.reduce((sum, u) => sum + (u.cacheWriteTokens ?? 0), 0)
      : undefined,
    source: usages.length > 1 ? 'mixed' : usages[0].source,
  };
}

// ============================================================================
// 共享上下文来源
// ============================================================================

/**
 * 检查消息是否有共享上下文来源（多变体使用）
 */
export function hasSharedContextSources(message: {
  sharedContext?: {
    ragSources?: unknown[];
    memorySources?: unknown[];
    graphSources?: unknown[];
    webSearchSources?: unknown[];
    multimodalSources?: unknown[];
  };
}): boolean {
  const ctx = message.sharedContext;
  if (!ctx) return false;
  return !!(
    (ctx.ragSources && ctx.ragSources.length > 0) ||
    (ctx.memorySources && ctx.memorySources.length > 0) ||
    (ctx.graphSources && ctx.graphSources.length > 0) ||
    (ctx.webSearchSources && ctx.webSearchSources.length > 0) ||
    (ctx.multimodalSources && ctx.multimodalSources.length > 0)
  );
}

// ============================================================================
// 文本提取
// ============================================================================

/**
 * 只提取可复制的对话正文。保留代码缩进与 Markdown 换行，空回复不回退到思考或工具数据。
 */
export function extractMessageContentFromBlocks(blocks: Block[]): string {
  const text = blocks.filter((block) => block.type === 'content' && block.content)
    .map((block) => block.content).join('\n');
  return text.trim() ? text : '';
}

// 仅匹配独立的小节名，避免覆盖「贝叶斯定理总结」等已有主题的标题。
const genericNoteHeadings = new Set([
  '核心纠正', '关键纠正', '纠正', '纠错', '误区纠正', '核心概念', '核心要点', '要点',
  '总结', '小结', '结论', '核心结论', '答案', '解析', '解答', '思路', '解题思路', '举例', '自测',
  'core correction', 'key correction', 'correction', 'correcting the misconception',
  'summary', 'conclusion', 'answer', 'solution', 'explanation', 'key points',
  'key takeaway', 'key takeaways', 'example', 'self-test',
]);

/** 仅用于聊天新建笔记，保留原始标题供追加、待办和导出使用。 */
export function suggestChatNoteTitle(title: string, sessionTitle?: string | null): string {
  const topic = sessionTitle?.replace(/\s+/g, ' ').trim();
  if (!topic || /^(?:新建?(?:对话|会话)|未命名(?:对话|会话)?|(?:new|untitled) (?:chat|conversation|session)|untitled)$/i.test(topic)) {
    return title;
  }
  const heading = title
    .replace(/[*_`~]/g, '')
    .replace(/^\s*(?:[（(]?[一二三四五六七八九十\d]+[.、．)）]\s*)?/, '')
    .replace(/[：:]?\s*$/, '')
    .trim();
  if (heading && !genericNoteHeadings.has(heading.toLowerCase())) return title;
  const suggestion = heading && !topic.toLowerCase().includes(heading.toLowerCase())
    ? `${topic} · ${heading}`
    : topic;
  const chars = Array.from(suggestion);
  return chars.length > 100 ? `${chars.slice(0, 99).join('')}…` : suggestion;
}

/**
 * 从内容中提取笔记标题（剥离所有级别 Markdown `#` 前缀与 XML 标签，避免标题残留 `## ` 或 `<thinking>`）
 */
export function extractNoteTitle(content: string, locale?: string): string {
  const headingMatch = content.match(/^#{1,6}\s+(.+?)\s*#*$/m);
  if (headingMatch) {
    const cleanedHeading = headingMatch[1]
      .replace(/<\/?[^>]+>/g, '')
      .replace(/[*_`~]/g, '')
      .trim();
    if (cleanedHeading.length > 0) return Array.from(cleanedHeading).slice(0, 100).join('');
  }
  const firstNonEmptyLine = content
    .split('\n')
    .map((line) => line.replace(/<\/?[^>]+>/g, '').replace(/^#{1,6}\s*/, '').replace(/\s*#*$/, '').trim())
    .find((line) => line.length > 0);
  if (firstNonEmptyLine) {
    const chars = Array.from(firstNonEmptyLine);
    return chars.slice(0, 60).join('') + (chars.length > 60 ? '...' : '');
  }
  return i18n.t('chatV2:messageItem.actions.noteDefaultTitle', {
    date: new Date().toLocaleDateString(locale ?? i18n.resolvedLanguage ?? i18n.language),
  });
}

// ============================================================================
// 助手消息块分段
// ============================================================================

export type AssistantRenderSegment =
  | { type: 'timeline'; blockIds: string[] }
  | { type: 'content'; blockId: string };

/**
 * 有独立交互的工具使用专用块渲染，
 * 不进时间线分组，走 BlockRendererWithStore → McpToolBlockComponent 路径
 */
export function isStandaloneToolBlock(block: Pick<Block, 'type' | 'toolName'>): boolean {
  if (block.type !== 'mcp_tool') return false;
  const bareName = block.toolName?.replace(/^builtin[-:]/, '').replace(/^mcp_/, '');
  return (
    block.toolName === 'builtin-desktop_prepare_cards' ||
    bareName === 'paper_save' ||
    bareName === 'dstu_plugin_propose_install'
  );
}

/** Both views subscribe to isEmpty, so a placeholder can stay out of the DOM
 * without missing its first token or separating two adjacent tool calls. */
export function buildAssistantSegments(blocks: readonly BlockSegmentMeta[]): AssistantRenderSegment[] {
  const segments: AssistantRenderSegment[] = [];
  // Keep the first ID stable when an empty placeholder precedes a tool.
  // Drop a whole group only if it has no visible steps.
  let hasVisibleStep = false;
  const finishTimeline = () => {
    if (!hasVisibleStep && segments.at(-1)?.type === 'timeline') segments.pop();
    hasVisibleStep = false;
  };
  for (const block of blocks) {
    if (block.type === 'content' && block.isEmpty) continue;

    const inTimeline = isTimelineBlockType(block.type) && !isStandaloneToolBlock(block);
    if (!inTimeline) finishTimeline();
    if (inTimeline) {
      hasVisibleStep ||= isVisibleTimelineBlock(block, !!block.thinkingPlaceholder);
      const previous = segments[segments.length - 1];
      if (previous?.type === 'timeline') {
        previous.blockIds.push(block.id);
      } else {
        segments.push({ type: 'timeline', blockIds: [block.id] });
      }
    } else {
      segments.push({ type: 'content', blockId: block.id });
    }
  }
  finishTimeline();
  return segments;
}

/** Replacing even one reply invalidates the previous rewind confirmation. */
export function sameMessageIds(ids: string[], confirmed: string[] | null): boolean {
  return ids.length === confirmed?.length && ids.every((id, index) => id === confirmed[index]);
}

/**
 * Chat V2 - 正文块渲染插件
 *
 * 渲染 AI 的主要回复内容
 * 自执行注册：import 即注册
 */

import React, { useMemo, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { resolveSourceWindowId } from '@/utils/sourceWindowId';
import { blockRegistry, type BlockComponentProps } from '../../registry';
import { StreamingBlockRenderer } from '../../components/renderers';
import { citationEvents } from '../../utils/citationEvents';
import { CitationHoverGroup } from './components/CitationPopover';
import { CitationSourceContext } from '../../utils/citationSourceContext';
import type { RetrievalSource, RetrievalSourceType } from './components/types';
import { useBlocksByIds, useMessage } from '../../hooks/useChatStore';
import {
  buildCitationLookup,
  extractSourcesFromMessageBlocks,
  extractSourcesFromSharedContext,
} from '../../components/panels/sourceAdapter';
import { citationSourceForItem, extractCitationLocator } from './components/citationLocator';
import { useStableSourceBlocks } from '../../components/panels/useStableSourceBlocks';
import { privateSourceBlocks } from '../../core/store/sharedContext';
import type { UnifiedSourceBundle, UnifiedSourceItem } from '../../components/panels/sourceTypes';
import type { CitationImageInfo } from '../../components/renderers/MarkdownRenderer';
import { sanitizeDanglingMarkdown } from '../../components/renderers/sanitizeDanglingMarkdown';
import { maskSecrets, shouldMaskUserContent } from '../../utils/secretMask';

// ============================================================================
// 正文块组件
// ============================================================================

/**
 * ContentBlock - 正文块渲染组件
 *
 * 功能：
 * 1. 流式 Markdown 渲染
 * 2. 代码高亮
 * 3. LaTeX 公式支持
 * 4. 暗色/亮色主题支持
 * 5. 用户消息展示级密钥/令牌默认脱敏（可切换显示原文，见 secretMask.ts）
 */
type ContentBlockBaseProps = Pick<BlockComponentProps, 'block' | 'isStreaming'> & {
  resolveCitationImage?: (type: RetrievalSourceType, index: number) => CitationImageInfo | null | undefined;
  /** 用户消息展示级脱敏后的正文；null/undefined 表示渲染原文（assistant 消息恒为 null） */
  maskedContent?: string | null;
  /** 本块被隐藏的敏感串数量；0/undefined 不渲染脱敏提示 */
  hiddenSecretCount?: number;
  /** 是否已切换为「显示原文」 */
  secretsRevealed?: boolean;
  /** 切换「显示原文 / 隐藏原文」 */
  onToggleSecrets?: () => void;
  /** 是否为用户消息（用于禁用原始 HTML 解析并保留字面文本） */
  isUserMessage?: boolean;
  messageShowsStop?: boolean;
};

/**
 * 脱敏提示行：`已隐藏 N 处疑似密钥/令牌` + `显示原文 / 隐藏原文` 按钮。
 *
 * 独立成组件是为了让未命中敏感串的块（绝大多数 assistant 消息）完全不调用
 * useTranslation、不产生额外 DOM —— 保持原渲染路径零开销。
 */
const SecretMaskNotice: React.FC<{
  count: number;
  revealed: boolean;
  onToggle: () => void;
}> = ({ count, revealed, onToggle }) => {
  const { t } = useTranslation('chatV2');

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground select-none">
      <span>{t('messageItem.secretMask.detected', { count })}</span>
      <DsButton
        variant="ghost"
        size="sm"
        aria-pressed={revealed}
        onClick={onToggle}
        className="!h-auto !min-h-0 !border-0 !bg-transparent !px-0 !py-0 !text-xs !font-normal text-muted-foreground underline decoration-dotted underline-offset-2 hover:!bg-transparent hover:text-foreground"
      >
        {revealed ? t('messageItem.secretMask.hide') : t('messageItem.secretMask.show')}
      </DsButton>
    </div>
  );
};

/**
 * 对用户消息中位于代码块/行内代码之外的原始 HTML 标签（如 `<script>` / `<img>` / `<!--...-->`）
 * 做字符实体转义，避免 Markdown 管线的 rehypeRaw 将其解析为真实 DOM：
 * - 防止 `<script>alert(1)</script>` 被消毒器整段剥离导致气泡变空白；
 * - 防止 `<img src=...>` 渲染成真实节点触发外部网络请求；
 * - 保留代码围栏、行内代码与常规 Markdown / LaTeX（如 `a < b`）。
 */
export function escapeHtmlTagsInUserMarkdown(raw: string): string {
  if (!raw || !raw.includes('<')) return raw;
  const codeSegments = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
  const htmlTagPattern = /<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*?)?\/?>/g;
  return raw
    .split(codeSegments)
    .map((segment, index) => {
      // 奇数下标是正则捕获组命中的代码块/行内代码，原样保留
      if (index % 2 === 1) return segment;
      return segment.replace(htmlTagPattern, (tag) =>
        tag.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      );
    })
    .join('');
}

const ContentBlockBase: React.FC<ContentBlockBaseProps> = ({
  block,
  isStreaming,
  resolveCitationImage,
  maskedContent,
  hiddenSecretCount,
  secretsRevealed,
  onToggleSecrets,
  isUserMessage,
  messageShowsStop,
}) => {
  const { t } = useTranslation('chatV2');
  const content = block.content || '';
  // 命中脱敏时用 masked 文本（默认）或原文（用户点「显示原文」后）渲染；
  // 用户消息再做一层非代码块 HTML 标签转义，保证字面可见且绝不触发真实 DOM 资源加载。
  const rawDisplayContent = maskedContent ?? content;
  const displayContent = useMemo(() => {
    if (isUserMessage) return escapeHtmlTagsInUserMarkdown(rawDisplayContent);
    // Keep partial formatting on Stop, without altering the continuation source
    // or hiding an unfinished link whose remaining tokens may never arrive.
    if (block.aborted && !isStreaming) {
      return sanitizeDanglingMarkdown(rawDisplayContent, { preservePartialLinks: true }).text;
    }
    return rawDisplayContent;
  }, [rawDisplayContent, block.aborted, isStreaming, isUserMessage]);
  const showSecretNotice = (hiddenSecretCount ?? 0) > 0 && onToggleSecrets != null;

  // P2-5：不再在这里额外挂 makeCitationRemarkPlugin。
  // MarkdownRenderer 检测到 onCitationClick/resolveCitationImage 后会自动注册
  // 同一插件，双份注册只会白跑一次 AST 遍历。

  // 同一条消息可能同时显示多个回答和共享检索面板，按实际预览的来源及窗口定向。
  const contentRef = React.useRef<HTMLDivElement>(null);
  const resolveSource = React.useContext(CitationSourceContext);
  const handleCitationClick = useCallback((type: string, index: number) => {
    const source = resolveSource?.(type as RetrievalSourceType, index);
    if (resolveSource && !source) return;
    citationEvents.emit({
      type: type as RetrievalSourceType,
      index,
      messageId: block.messageId,
      itemId: source?.id,
      sourceWindowId: resolveSourceWindowId(contentRef.current),
    });
  }, [block.messageId, resolveSource]);

  // 无内容时显示占位符
  if (!content && !isStreaming) {
    return null;
  }

  return (
    <div ref={contentRef} className="chat-message-body chat-message-body--markdown min-w-0 max-w-full">
      <CitationHoverGroup key={block.id}>
        <StreamingBlockRenderer
          content={displayContent}
          isStreaming={isStreaming ?? false}
          onCitationClick={handleCitationClick}
          resolveCitationImage={resolveCitationImage}
          blockId={block.id}
          messageId={block.messageId}
        />
      </CitationHoverGroup>
      {block.aborted && !isStreaming && !isUserMessage && !messageShowsStop && (
        <p
          data-testid="content-block-aborted-notice"
          className="mt-2 text-xs text-muted-foreground/75 select-none"
        >
          {t('inputBar.streamStopped', { defaultValue: '已停止生成' })}
        </p>
      )}
      {showSecretNotice && (
        <SecretMaskNotice
          count={hiddenSecretCount ?? 0}
          revealed={secretsRevealed ?? false}
          onToggle={onToggleSecrets}
        />
      )}
    </div>
  );
};

const PDF_OR_IMAGE_CITATION_RESOURCE_TYPES = new Set([
  'pdf',
  'textbook',
  'exam',
  'attachment',
  'image',
  'file',
  'multimodal',
]);

const NON_PDF_CITATION_ID_PREFIXES = ['mm_', 'mindmap_', 'note_', 'essay_', 'tr_'];

function isPdfOrImageCitationResource(item: UnifiedSourceItem): boolean {
  const resourceType = typeof item.resourceType === 'string'
    ? item.resourceType.trim().toLowerCase()
    : '';
  if (!resourceType || !PDF_OR_IMAGE_CITATION_RESOURCE_TYPES.has(resourceType)) {
    return false;
  }
  const sourceId = (item.sourceId || item.raw?.source_id || '').trim().toLowerCase();
  const resourceId = (item.resourceId || '').trim().toLowerCase();
  if (
    NON_PDF_CITATION_ID_PREFIXES.some(
      (prefix) => sourceId.startsWith(prefix) || resourceId.startsWith(prefix),
    )
  ) {
    return false;
  }
  return true;
}

const ContentBlockWithStore: React.FC<BlockComponentProps> = ({ block, isStreaming, store }) => {
  const message = useMessage(store!, block.messageId);
  // 并排回答各自拥有检索编号，不能统一取当前激活回答。变体块也不在 message.blockIds 中。
  const sourceIds = useMemo(() => {
    if (!message?.variants?.length) return message?.blockIds ?? [];
    const [owner, ...others] = message.variants.filter(variant => variant.blockIds.includes(block.id));
    if (!owner || !others.length) return owner?.blockIds ?? [];
    // A shared historical paragraph has no unique owner. Never borrow a
    // private numbered citation from whichever answer happened to come first.
    return owner.blockIds.filter(id => others.every(variant => variant.blockIds.includes(id)));
  }, [block.id, message?.variants, message?.blockIds]);
  const messageBlocks = useBlocksByIds(store!, sourceIds);
  const content = block.content || '';

  // 🔐 用户消息展示级脱敏（assistant 消息不处理）：
  // - 仅 role === 'user' 且确实命中敏感串才启用；未命中/assistant 完全走原渲染路径；
  // - 用户消息内容非流式，按 content 缓存检测结果；只有命中时才会出现第二次扫描
  //   （shouldMaskUserContent 内部已做一次，maskSecrets 复扫），成本可忽略。
  const secretMask = useMemo(() => {
    if (!shouldMaskUserContent(message?.role, content)) return null;
    const result = maskSecrets(content);
    return result.count > 0 ? result : null;
  }, [message?.role, content]);
  const hiddenSecretCount = secretMask?.count ?? 0;

  // 「显示原文」只对当前块、当前内容生效；内容一变（编辑/重试）自动回到默认脱敏，
  // 不依赖 effect，避免先闪过一帧原文。
  const [secretReveal, setSecretReveal] = useState<{ content: string; revealed: boolean } | null>(null);
  const secretsRevealed =
    secretReveal !== null && secretReveal.content === content && secretReveal.revealed;
  const toggleSecrets = useCallback(() => {
    setSecretReveal((prev) => ({
      content,
      revealed: !(prev !== null && prev.content === content && prev.revealed),
    }));
  }, [content]);

  // 流式期间 content 块每次 flush 换新引用会让 messageBlocks 整体换引用；
  // 先折叠为"仅来源相关块"的稳定数组，来源未变时 sourceBundle 保持同一引用，
  // 下游三个 resolver 回调与 CitationSourceContext value 不再每次 flush 击穿
  // MemoizedBlock 的已完成块缓存
  const sourceBlocks = useStableSourceBlocks(messageBlocks);
  const inheritedSourceBundle = message?._meta?.inheritedSourceBundle as UnifiedSourceBundle | undefined;
  const citationLookup = useMemo(() => {
    const extracted = extractSourcesFromMessageBlocks(privateSourceBlocks(sourceBlocks, message?.sharedContext));
    const shared = extractSourcesFromSharedContext(message?.sharedContext);
    if (extracted?.total) return buildCitationLookup(extracted, shared);
    return buildCitationLookup(shared ?? inheritedSourceBundle);
  }, [sourceBlocks, inheritedSourceBundle, message?.sharedContext]);

  const findSourceItem = useCallback((type: RetrievalSourceType, index: number) => {
    return citationLookup.get(`${type}:${index}`);
  }, [citationLookup]);

  const resolveCitationImage = useCallback((type: RetrievalSourceType, index: number) => {
    const item = findSourceItem(type, index);
    if (!item) return null;

    // 优先使用后端返回的明确图片字段；item.link 对网页/非图片资源不是图片，仅多模态或显式图片 URL 才用
    const thumbnail = item.multimodal?.thumbnailBase64;
    const url = item.imageUrl || (thumbnail ? `data:image/jpeg;base64,${thumbnail}` : undefined);

    // 仅 PDF/图片类文档允许走 getPdfPageImage 异步拉取页面图；
    // 导图（mindmap/mindmaps）、笔记（note/notes）等严禁调用 PDF 页面接口。
    const canLoadPdfPage = Boolean(
      item.resourceId
      && isPdfOrImageCitationResource(item)
      && extractCitationLocator(citationSourceForItem(item)).kind === 'page'
    );

    if (!url && !canLoadPdfPage) return null;

    return {
      url,
      title: item.title,
      // PDF 页面图片异步加载所需字段
      resourceId: canLoadPdfPage ? item.resourceId : undefined,
      pageIndex: canLoadPdfPage ? item.pageIndex ?? item.multimodal?.pageIndex : undefined,
      resourceType: item.resourceType,
    };
  }, [findSourceItem]);

  // 🆕 P0-2 / S1：正文徽章 hover 即时预览所需的来源数据（标题/snippet/score/url + 精确页码/时间戳/本地资源定位），
  // 经 CitationSourceContext 跨过中间渲染层直达 CitationBadgeWithPopover
  const resolveCitationSource = useCallback((type: RetrievalSourceType, index: number): RetrievalSource | null => {
    const item = findSourceItem(type, index);
    return item ? citationSourceForItem(item) : null;
  }, [findSourceItem]);

  return (
    <CitationSourceContext.Provider value={resolveCitationSource}>
      <ContentBlockBase
        block={block}
        isStreaming={isStreaming}
        resolveCitationImage={resolveCitationImage}
        // 默认渲染脱敏文本；用户点「显示原文」后传 null 回退原文
        maskedContent={secretMask != null && !secretsRevealed ? secretMask.masked : null}
        hiddenSecretCount={hiddenSecretCount}
        secretsRevealed={secretsRevealed}
        onToggleSecrets={hiddenSecretCount > 0 ? toggleSecrets : undefined}
        isUserMessage={message?.role === 'user'}
        messageShowsStop={message?.role === 'assistant' && !message.variants?.length}
      />
    </CitationSourceContext.Provider>
  );
};

const ContentBlock: React.FC<BlockComponentProps> = React.memo(({ store, ...rest }) => {
  if (!store) {
    return <ContentBlockBase {...rest} />;
  }
  return <ContentBlockWithStore store={store} {...rest} />;
});

// ============================================================================
// 自动注册
// ============================================================================

blockRegistry.register('content', {
  type: 'content',
  component: ContentBlock,
  onAbort: 'keep-content', // 中断时保留已生成内容
});

// 导出组件（可选，用于测试）
export { ContentBlock };

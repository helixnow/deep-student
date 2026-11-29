/**
 * Chat V2 - BlockRenderer 块渲染组件
 *
 * 职责：从 blockRegistry 获取组件，渲染块
 * 约束：禁止 switch/case，只能从注册表获取组件
 */

import React, { useMemo, useCallback, useSyncExternalStore, Component, memo } from 'react';
import type { ReactNode, ErrorInfo } from 'react';
import type { StoreApi } from 'zustand';
import { useTranslation } from 'react-i18next';
import { Warning, ArrowCounterClockwise } from '@phosphor-icons/react';
import { getErrorMessage } from '@/utils/errorUtils';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { reportFrontendError } from '@/logging/errorReporter';
import { blockRegistry, type BlockRendererPlugin } from '../registry';
import type { Block, ChatStore } from '../core/types';
import { useBlock, useIsBlockActive } from '../hooks/useChatStore';
import { sessionSwitchPerf } from '../debug/sessionSwitchPerf';

// ============================================================================
// 来源块类型列表（这些块只在 SourcePanelV2 中统一显示，不在消息流中渲染）
// ============================================================================

/**
 * 不在消息流中单独渲染的块类型
 * 这些块的数据会被 SourcePanelV2 提取并在来源面板中统一展示
 */
const SOURCE_BLOCK_TYPES = new Set(['rag', 'memory', 'web_search', 'multimodal_rag']);

// ============================================================================
// Block Error Boundary
// ============================================================================

interface BlockErrorBoundaryProps {
  children: ReactNode;
  block: Block;
  onReset?: () => void;
}

interface BlockErrorBoundaryState {
  hasError: boolean;
  error: string | null;
  prevBlockId?: string;
}

/**
 * 块渲染错误边界
 * 当块渲染出错时，显示错误信息而不是让整个消息列表崩溃
 */
class BlockErrorBoundary extends Component<BlockErrorBoundaryProps, BlockErrorBoundaryState> {
  constructor(props: BlockErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: unknown): Partial<BlockErrorBoundaryState> {
    return { hasError: true, error: getErrorMessage(error) };
  }

  // 当 block ID 变化时（新的块），自动重置错误状态
  static getDerivedStateFromProps(
    props: BlockErrorBoundaryProps,
    state: BlockErrorBoundaryState
  ): Partial<BlockErrorBoundaryState> | null {
    if (state.prevBlockId !== props.block.id) {
      return {
        hasError: false,
        error: null,
        prevBlockId: props.block.id,
      };
    }
    return null;
  }

  componentDidCatch(error: unknown, errorInfo: ErrorInfo): void {
    console.error(
      '[BlockRenderer] Block render error:',
      'blockId:', this.props.block.id,
      'type:', this.props.block.type,
      'error:', getErrorMessage(error),
      error,
      'componentStack:', errorInfo.componentStack
    );
    void reportFrontendError(error, {
      kind: 'REACT_ERROR_BOUNDARY',
      component: 'chat-block-renderer',
      extra: {
        blockId: this.props.block.id,
        blockType: this.props.block.type,
        componentStack: errorInfo.componentStack,
      },
    }).catch(() => undefined);
  }

  handleReset = (): void => {
    this.setState({ hasError: false, error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <BlockErrorFallbackUI
          error={this.state.error}
          block={this.props.block}
          onReset={this.handleReset}
        />
      );
    }
    return this.props.children;
  }
}

// 错误回退 UI 组件（函数组件，可使用 hooks）
interface BlockErrorFallbackUIProps {
  error: string | null;
  block: Block;
  onReset: () => void;
}

const BlockErrorFallbackUI: React.FC<BlockErrorFallbackUIProps> = ({
  error,
  block,
  onReset,
}) => {
  const { t } = useTranslation('chatV2');

  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
      <div className="flex items-center gap-2 mb-2">
        <Warning size={14} className="text-destructive" />
        <span className="text-sm font-medium text-destructive">
          {t('error.blockRenderFailed')}
        </span>
        <span className="text-xs text-muted-foreground font-mono">
          [{block.type}]
        </span>
        <DsButton variant="ghost" size="sm" onClick={onReset} className="ml-auto text-destructive hover:bg-destructive/10 [@media(pointer:coarse)]:!min-h-11">
          <ArrowCounterClockwise size={12} />
          {t('error.retry')}
        </DsButton>
      </div>
      <div className="text-xs text-muted-foreground bg-background/50 rounded p-2 font-mono break-all">
        {error || t('error.unknownError')}
      </div>
      {/* 显示块的原始内容（如果有） */}
      {block.content && (
        <details className="mt-2">
          <summary className="text-xs text-muted-foreground cursor-pointer hover:text-foreground [@media(pointer:coarse)]:min-h-11">
            {t('error.showContent')}
          </summary>
          <CustomScrollArea fullHeight={false} className="mt-1 max-h-32 rounded" viewportClassName="max-h-32">
            <pre className="text-xs text-muted-foreground bg-background/50 p-2 whitespace-pre-wrap break-words">
              {block.content}
            </pre>
          </CustomScrollArea>
        </details>
      )}
    </div>
  );
};

// ============================================================================
// Props 定义
// ============================================================================

export interface BlockRendererProps {
  /** 块数据 */
  block: Block;
  /** 是否正在流式生成 */
  isStreaming?: boolean;
  /** 自定义类名 */
  className?: string;
}

// ============================================================================
// 通用块组件（Fallback）
// ============================================================================

/** Fallback 输出预览上限（避免超大 payload 拖垮渲染） */
const GENERIC_OUTPUT_MAX_CHARS = 4000;

/** 安全序列化：循环引用/BigInt 等 JSON.stringify 会抛错的场景降级为 String() */
function safeStringifyToolOutput(output: unknown): string {
  try {
    const json = JSON.stringify(output, null, 2);
    const text = json ?? String(output);
    return text.length > GENERIC_OUTPUT_MAX_CHARS
      ? text.slice(0, GENERIC_OUTPUT_MAX_CHARS) + '\n…'
      : text;
  } catch {
    return String(output);
  }
}

/**
 * GenericBlock - 未知块类型的 Fallback 渲染
 */
const GenericBlock: React.FC<{ block: Block; isStreaming?: boolean }> = ({
  block,
  isStreaming,
}) => {
  const { t } = useTranslation('chatV2');
  const outputPreview = useMemo(
    () => (block.toolOutput ? safeStringifyToolOutput(block.toolOutput) : ''),
    [block.toolOutput]
  );

  return (
    <div className="p-3 bg-muted/50 rounded-md border border-border">
      <div className="text-xs text-muted-foreground mb-1">
        {t('blocks.generic.unknownType')}: <code className="font-mono">{block.type}</code>
      </div>
      {block.content && (
        <pre className="text-sm whitespace-pre-wrap break-words">
          {block.content}
        </pre>
      )}
      {outputPreview && (
        <CustomScrollArea fullHeight={false} className="max-h-60" viewportClassName="max-h-60">
          <pre className="text-sm text-muted-foreground whitespace-pre-wrap break-words">
            {outputPreview}
          </pre>
        </CustomScrollArea>
      )}
      {isStreaming && (
        <span className="inline-block w-2 h-4 bg-primary animate-pulse ml-1" />
      )}
    </div>
  );
};

// ============================================================================
// 组件实现
// ============================================================================

/**
 * 订阅 blockRegistry 中某个类型的渲染插件（未注册则回退到 'generic'）。
 * 快照是插件对象本身：别的类型登记或撤销时引用不变，不会重渲染；晚到的登记（社区插件）会触发重渲染。
 */
function useBlockPlugin(type: string): BlockRendererPlugin | undefined {
  const getSnapshot = useCallback(() => blockRegistry.get(type) ?? blockRegistry.get('generic'), [type]);
  return useSyncExternalStore(subscribeBlockRegistry, getSnapshot, getSnapshot);
}

/** 不可订阅的注册表（旧形状，只有 get）退化为渲染时读取。 */
function subscribeBlockRegistry(listener: () => void): () => void {
  return typeof blockRegistry.subscribe === 'function' ? blockRegistry.subscribe(listener) : () => {};
}

/**
 * BlockRenderer 块渲染组件
 *
 * 核心逻辑：
 * 1. 跳过来源类型块（rag, memory, web_search, multimodal_rag），这些块由 SourcePanelV2 统一渲染
 * 2. 从 blockRegistry 获取对应类型的渲染组件（订阅注册表，晚注册的类型也能渲染）
 * 3. 如果未注册，优先回退到注册的 'generic' 插件（i18n + 状态展示更完整），
 *    再兜底到本地 GenericBlock
 * 4. 禁止使用 switch/case 进行类型判断
 */
const BlockRendererInner: React.FC<BlockRendererProps> = ({
  block,
  isStreaming = false,
  className,
}) => {
  // 📊 细粒度打点：BlockRenderer render
  sessionSwitchPerf.mark('br_render', { blockType: block.type });

  // 从注册表获取渲染插件（禁止 switch/case）；hooks 必须在 early return 之前
  const plugin = useBlockPlugin(block.type);

  // 跳过来源类型块，这些块只在 SourcePanelV2 中统一展示
  if (SOURCE_BLOCK_TYPES.has(block.type)) {
    return null;
  }

  // 获取渲染组件，未注册则使用 GenericBlock
  const Component = plugin?.component ?? GenericBlock;

  return (
    <div className={cn('block-renderer min-w-0 max-w-full', className)}>
      <BlockErrorBoundary block={block}>
        <Component block={block} isStreaming={isStreaming} />
      </BlockErrorBoundary>
    </div>
  );
};

/**
 * 🚀 memo：父组件（消息项）重渲染时，block 引用未变的块跳过重渲染。
 * store 对块做不可变更新，流式期间只有变化的块换引用，浅比较即可。
 */
export const BlockRenderer = memo(BlockRendererInner);

export default BlockRenderer;

// ============================================================================
// 🚀 P1 性能优化：BlockRendererWithStore - 独立订阅单个 block
// ============================================================================

export interface BlockRendererWithStoreProps {
  /** Store 实例 */
  store: StoreApi<ChatStore>;
  /** 块 ID */
  blockId: string;
  /** 自定义类名 */
  className?: string;
}

/**
 * BlockRendererWithStore - 按 blockId 独立订阅的块渲染组件
 *
 * 🚀 性能优化特点：
 * 1. 使用 useBlock 只订阅单个 block，而非整个 blocks Map
 * 2. 使用 useIsBlockActive 只订阅单个 block 的流式状态
 * 3. 使用 React.memo 避免父组件重渲染时的不必要重渲染
 * 4. 当其他 block 更新时，此组件不会重渲染
 *
 * 使用场景：在 MessageItem 中替代直接传递 block 对象的 BlockRenderer
 */
const BlockRendererWithStoreInner: React.FC<BlockRendererWithStoreProps> = ({
  store,
  blockId,
  className,
}) => {
  // 🚀 细粒度订阅：只订阅单个 block
  const block = useBlock(store, blockId);
  
  // 🚀 细粒度订阅：只订阅此 block 的流式状态
  const isStreaming = useIsBlockActive(store, blockId);

  // 从注册表获取渲染插件；未注册类型回退到注册的 'generic' 插件，再兜底本地 GenericBlock
  const plugin = useBlockPlugin(block?.type ?? '');

  // 块不存在时返回 null
  if (!block) {
    return null;
  }

  // 跳过来源类型块
  if (SOURCE_BLOCK_TYPES.has(block.type)) {
    return null;
  }

  const Component = plugin?.component ?? GenericBlock;

  return (
    <div className={cn('block-renderer min-w-0 max-w-full', className)}>
      <BlockErrorBoundary block={block}>
        {/* 🔧 P1-24: 传递 store 用于块级操作（如 MCP 工具重试） */}
        <Component block={block} isStreaming={isStreaming} store={store} />
      </BlockErrorBoundary>
    </div>
  );
};

/**
 * 🚀 性能优化：使用 React.memo 包装
 * 
 * 只有当 store 引用、blockId 或 className 变化时才重渲染
 * 由于内部使用 useBlock/useIsBlockActive 独立订阅，
 * 其他 block 的变化不会触发此组件重渲染
 */
export const BlockRendererWithStore = memo(
  BlockRendererWithStoreInner,
  (prevProps, nextProps) => {
    return (
      prevProps.store === nextProps.store &&
      prevProps.blockId === nextProps.blockId &&
      prevProps.className === nextProps.className
    );
  }
);

/**
 * UnifiedAppPanel - 统一应用面板
 *
 * Learning Hub 的唯一原生应用面板，所有资源类型共用同一个底层容器。
 * 通过 DSTU 协议获取资源上下文，根据资源类型动态渲染对应的内容视图。
 *
 * 支持的资源类型：
 * - note: 笔记
 * - textbook: 教材
 * - exam: 题目集识别
 * - translation: 翻译
 * - essay: 作文批改
 */

import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowClockwise, CircleNotch, WarningCircle } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { dstu } from '@/dstu';
import { reportError } from '@/shared/result';
import type { DstuNode } from '@/dstu/types';
import type { ResourceType } from '../types';
import type { ContentSaveState } from '@/features/workbench/apps/content/contentDirtyRegistry';
import type { NoteBreadcrumbItem } from '@/features/notes/components/NotesEditorHeader';
import { DsButton } from '@/components/ui/DsButton';
import { AppContentErrorBoundary } from './AppContentErrorBoundary';

// 🔧 修复：NoteContentView 不使用懒加载（避免 Suspense 导致 Crepe 初始化卡住）
import NoteContentView from './views/NoteContentView';

// 懒加载其他资源类型的内容视图
const TextbookContentView = lazy(() => import('./views/TextbookContentView'));
const ExamContentView = lazy(() => import('./views/ExamContentView'));
const TranslationContentView = lazy(() => import('./views/TranslationContentView'));
const EssayContentView = lazy(() => import('./views/EssayContentView'));
const ImageContentView = lazy(() => import('./views/ImageContentView'));
const FileContentView = lazy(() => import('./views/FileContentView'));
// 🔧 MindMapContentView
const MindMapContentView = lazy(() => import('@/features/mindmap/MindMapContentView').then(module => ({ default: module.MindMapContentView })));

// ============================================================================
// 类型定义
// ============================================================================

export interface UnifiedAppPanelProps {
  /** 资源类型 */
  type: ResourceType;
  /** 资源 ID */
  resourceId: string;
  /** DSTU 真实路径（用户在 Learning Hub 中看到的文件夹路径，如 /1111/abc.pdf） */
  dstuPath: string;
  /** 标签标题可独立于资源加载更新。 */
  title?: string;
  /** 关闭回调 */
  onClose?: () => void;
  /** 标题变更回调（资源加载后更新标题） */
  onTitleChange?: (title: string) => void;
  /** 是否只读（透传给各 ContentView） */
  readOnly?: boolean;
  /** ★ 标签页：当前面板是否为活跃面板 */
  isActive?: boolean;
  /** A tiled reader can be visible while keyboard focus belongs to its neighbor. */
  isVisible?: boolean;
  /** Workbench hosts can request focus after their internal tab becomes active. */
  focusOnActive?: boolean;
  /** Limits explicitly scoped navigation requests to this reader instance. */
  focusScopeId?: string;
  pdfToolbarVariant?: 'reader' | 'preview';
  /** Editor save state for a parent tab strip; optional outside the workbench. */
  onSaveStateChange?: (state: ContentSaveState) => void;
  /** Owning Workbench window, used to bind ACR to the exact editor instance. */
  hostWindowId?: string;
  /** 递增时强制重新加载资源（移动端「重载标签页」） */
  reloadNonce?: number;
  /** 自定义类名 */
  className?: string;
  /** Workbench resource windows must not render a different app behind their shell. */
  strictType?: boolean;
  /** Unified preview windows route by the loaded DSTU node instead of the launcher hint. */
  preferNodeType?: boolean;
  /** Receives the resolved node without forcing an additional DSTU request in an app shell. */
  onNodeLoaded?: (node: DstuNode) => void;
  /** 宿主已提供统一属性面板（如笔记工作台右侧栏）时，隐藏视图内嵌属性浮层入口 */
  propertiesPanelDisabled?: boolean;
  /** 宿主已在侧边栏提供设置标签时，子应用将设置渲染为完整内容页并隐藏内部入口 */
  externalSettingsNavigation?: boolean;
  /** 外部设置标签当前是否选中（仅与 externalSettingsNavigation 配合使用） */
  externalSettingsOpen?: boolean;
  /** DSTU 笔记面包屑路径（由工作区或资源库宿主提供） */
  noteBreadcrumbs?: readonly NoteBreadcrumbItem[];
  /** 点击面包屑文件夹/笔记项时的宿主定位回调 */
  onNoteBreadcrumbClick?: (item: NoteBreadcrumbItem) => void;
  /** 右侧常驻大纲已展开时隐藏画布右侧悬浮目录，避免双大纲重叠 */
  suppressFloatingToc?: boolean;
}

export interface ContentViewProps {
  /** DSTU 节点数据 */
  node: DstuNode;
  /** 展示路径可能不含 ID，读写始终使用 node.path。 */
  displayPath?: string;
  displayTitle?: string;
  /** 关闭回调 */
  onClose?: () => void;
  /** 标题变更回调（子视图标题更新后通知父级同步） */
  onTitleChange?: (title: string) => void;
  /** 是否只读 */
  readOnly?: boolean;
  /** ★ 标签页：当前视图是否为活跃标签页 */
  isActive?: boolean;
  isVisible?: boolean;
  /** Request focus when this note view becomes the active workbench tab. */
  focusOnActive?: boolean;
  focusScopeId?: string;
  pdfToolbarVariant?: 'reader' | 'preview';
  /** Report the current editor save state to an owning tab strip. */
  onSaveStateChange?: (state: ContentSaveState) => void;
  /** Owning Workbench window, absent in standalone Learning Hub views. */
  hostWindowId?: string;
  /** 宿主已提供统一属性面板时为 true，视图应隐藏自带的属性浮层入口 */
  propertiesPanelDisabled?: boolean;
  /** 宿主已提供设置标签时为 true，设置应作为完整内容页呈现 */
  externalSettingsNavigation?: boolean;
  /** 宿主设置标签的受控选中状态 */
  externalSettingsOpen?: boolean;
  /** DSTU 笔记面包屑路径 */
  noteBreadcrumbs?: readonly NoteBreadcrumbItem[];
  /** 点击面包屑项回调 */
  onNoteBreadcrumbClick?: (item: NoteBreadcrumbItem) => void;
  /** 右侧大纲面板常驻展开时抑制画布悬浮目录 */
  suppressFloatingToc?: boolean;
}

// ============================================================================
// 组件实现
// ============================================================================

/** 可由 node.type 自动纠正路由的资源类型集合 */
const SUPPORTED_TYPES: readonly ResourceType[] = [
  'note', 'textbook', 'exam', 'translation', 'essay', 'image', 'file', 'mindmap',
];

/** files 表资源（含 PDF/图片附件 att_*、file_*）在不同入口可能以 file/image/textbook 互转。 */
const FILE_COMPATIBLE_TYPES: ReadonlySet<ResourceType> = new Set(['file', 'image', 'textbook']);

/** 资源类型 → 内容视图；以 thunk 延迟读取组件绑定，避免模块环/HMR 下顶层访问 NoteContentView 触发 TDZ；mindmap 需要额外 props，单独渲染。 */
const CONTENT_VIEWS: Partial<Record<ResourceType, () => React.ComponentType<ContentViewProps>>> = {
  note: () => NoteContentView,
  textbook: () => TextbookContentView,
  exam: () => ExamContentView,
  translation: () => TranslationContentView,
  essay: () => EssayContentView,
  image: () => ImageContentView,
  file: () => FileContentView,
};

/**
 * 加载指示延迟：快速加载（< 该阈值）不闪现 spinner，切换资源时视觉更平滑。
 * 延迟期间面板保持空白背景（布局尺寸不变），超时后才显示加载 UI。
 */
const LOADING_INDICATOR_DELAY_MS = 150;

/** 统一加载占位（初始加载与懒加载 Suspense 共用，避免两种加载态样式不一致） */
const PanelLoading: React.FC<{ label: string; delayMs?: number }> = ({
  label,
  delayMs = LOADING_INDICATOR_DELAY_MS,
}) => {
  const [visible, setVisible] = useState(delayMs <= 0);

  useEffect(() => {
    if (delayMs <= 0) return;
    const timer = window.setTimeout(() => setVisible(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs]);

  // 占位容器始终撑满面板（h-full），避免 spinner 出现/消失引起滚动条或布局跳动
  return (
    <div className="flex items-center justify-center h-full" role="status" aria-live="polite">
      {visible && (
        <>
          <CircleNotch size={24} className="animate-spin text-muted-foreground" aria-hidden="true" />
          <span className="ml-2 text-muted-foreground">{label}</span>
        </>
      )}
    </div>
  );
};

/**
 * 统一应用面板
 */
export const UnifiedAppPanel: React.FC<UnifiedAppPanelProps> = ({
  type,
  resourceId,
  dstuPath,
  title,
  onClose,
  onTitleChange,
  readOnly,
  isActive,
  isVisible,
  focusOnActive = false,
  focusScopeId,
  pdfToolbarVariant,
  onSaveStateChange,
  hostWindowId,
  reloadNonce = 0,
  className,
  strictType = false,
  preferNodeType = false,
  onNodeLoaded,
  propertiesPanelDisabled = false,
  externalSettingsNavigation = false,
  externalSettingsOpen,
  noteBreadcrumbs,
  onNoteBreadcrumbClick,
  suppressFloatingToc = false,
}) => {
  const { t } = useTranslation(['learningHub', 'common', 'dstu']);

  // 状态
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [node, setNode] = useState<DstuNode | null>(null);
  const [localReloadNonce, setLocalReloadNonce] = useState(0);

  // ★ 标签页修复：用 ref 持有 onTitleChange，避免其引用变化导致 useEffect 重新触发 dstu.get()
  //   TabPanelContainer 在 tab 增删时会重建闭包，如果 onTitleChange 在 deps 中会导致所有已有 tab 重新加载
  const titleRef = useRef(title);
  titleRef.current = title;
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;

  // ★ onClose 同理走 ref，保证传给子视图的 commonProps 引用稳定（避免父级重建闭包导致子视图无谓重渲染）
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const onNodeLoadedRef = useRef(onNodeLoaded);
  onNodeLoadedRef.current = onNodeLoaded;

  const onSaveStateChangeRef = useRef(onSaveStateChange);
  onSaveStateChangeRef.current = onSaveStateChange;

  // ★ 资源标识变化时在 render 阶段同步进入加载态（React 官方「根据 props 调整 state」模式），
  //   消除 effect 生效前旧资源内容在新标识下多渲染一帧的问题
  const loadKey = `${resourceId}:${reloadNonce}:${localReloadNonce}`;
  const [prevLoadKey, setPrevLoadKey] = useState(loadKey);
  if (prevLoadKey !== loadKey) {
    setPrevLoadKey(loadKey);
    setIsLoading(true);
    setError(null);
  }

  // 加载资源数据
  useEffect(() => {
    // ★ 竞态防护：resourceId 快速切换时，丢弃已过期请求的结果，避免旧资源覆盖新资源
    let cancelled = false;
    const titleAtStart = titleRef.current;

    const loadResource = async () => {
      setIsLoading(true);
      setError(null);

      // ★ FIX: 始终使用 resourceId 获取资源（resourceId 总是包含合法的 DSTU ID 如 note_xxx）
      // dstuPath 可能是人类可读路径（如 "高考复习/笔记标题"），不包含 resource ID，
      // 传给 dstu.get() 会导致 "Invalid DSTU path: Path must contain a resource ID" 错误
      const path = resourceId.startsWith('/') ? resourceId : `/${resourceId}`;
      const result = await dstu.get(path);
      if (cancelled) return;

      if (!result.ok) {
        reportError(result.error, t('dstu:resource.getResource', { defaultValue: 'Load resource' }));
        setError(result.error.toUserMessage());
        setIsLoading(false);
        return;
      }

      if (!result.value) {
        setError(t('error.resourceNotFound'));
        setIsLoading(false);
        return;
      }

      setNode(result.value);
      onNodeLoadedRef.current?.(result.value);
      // 恢复标签时宿主可能已经重绑了更新的标题，不回写过期名称。
      if (titleRef.current === titleAtStart) {
        onTitleChangeRef.current?.(result.value.name || t('common:untitled'));
      }
      setIsLoading(false);
    };

    void loadResource();
    return () => {
      cancelled = true;
    };
    // ★ 只在资源标识或重载计数变化时重新加载；t 变化不触发资源重取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resourceId, reloadNonce, localReloadNonce]);

  // 稳定的标题回调：引用不随父级重渲染变化，避免破坏 commonProps 的 memo
  const handleTitleChange = useCallback((newTitle: string) => {
    onTitleChangeRef.current?.(newTitle);
  }, []);

  // 稳定的关闭回调；保持「未传 onClose 时子视图收到 undefined」的语义（子视图据此决定是否渲染关闭按钮）
  const hasOnClose = Boolean(onClose);
  const handleClose = useCallback(() => {
    onCloseRef.current?.();
  }, []);

  const handleSaveStateChange = useCallback((state: ContentSaveState) => {
    onSaveStateChangeRef.current?.(state);
  }, []);

  const rawNodeType = node?.type;
  const nodeType = node && SUPPORTED_TYPES.includes(node.type as ResourceType)
    ? (node.type as ResourceType)
    : null;
  const shouldPreferExplicitType =
    !preferNodeType &&
    (type === 'image' || type === 'file') &&
    nodeType !== 'textbook';
  const fileTypesAreCompatible =
    nodeType != null &&
    FILE_COMPATIBLE_TYPES.has(type) &&
    FILE_COMPATIBLE_TYPES.has(nodeType);
  const typeMismatch =
    strictType && node != null && (nodeType == null || (nodeType !== type && !fileTypesAreCompatible))
      ? t('error.resourceTypeMismatch', {
          expected: type,
          actual: rawNodeType || 'unknown',
        })
      : null;
  const resolvedType: ResourceType = shouldPreferExplicitType
    ? type
    : (nodeType
      ? nodeType
      : type);

  // ★ 性能：memo 化 commonProps，避免每次渲染都传新对象给内容视图（导致其内部 effect/memo 失效）
  const commonProps = useMemo<ContentViewProps | null>(() => {
    if (!node) return null;
    return {
      node,
      displayPath: dstuPath && dstuPath !== `/${node.id}` ? dstuPath : node.path,
      displayTitle: title || undefined,
      onClose: hasOnClose ? handleClose : undefined,
      onTitleChange: handleTitleChange,
      readOnly,
      isActive,
      isVisible,
      focusOnActive,
      focusScopeId,
      pdfToolbarVariant,
      onSaveStateChange: handleSaveStateChange,
      hostWindowId,
      propertiesPanelDisabled,
      externalSettingsNavigation,
      externalSettingsOpen,
      noteBreadcrumbs,
      onNoteBreadcrumbClick,
      suppressFloatingToc,
    };
  }, [node, dstuPath, title, hasOnClose, handleClose, handleTitleChange, readOnly, isActive, isVisible, focusOnActive, focusScopeId, pdfToolbarVariant, handleSaveStateChange, hostWindowId, propertiesPanelDisabled, externalSettingsNavigation, externalSettingsOpen, noteBreadcrumbs, onNoteBreadcrumbClick, suppressFloatingToc]);

  // ★ 性能：memo 化视图元素。元素引用不变时 React 会直接跳过该子树的重渲染
  //（即使子组件未包 React.memo），使父级因 className/闭包变化引起的重渲染不再波及内容视图
  const contentView = useMemo(() => {
    if (!node || !commonProps) return null;
    if (resolvedType === 'mindmap') {
      // 与 Workbench Notes 路径（NotesWorkspaceApp）对齐：
      // storeInstanceId 隔离多标签 store 路由；focusOnActive 使激活标签自动获得键盘焦点；
      // onSaveStateChange 让标签页能显示 dirty/saving 状态。
      return (
        <MindMapContentView
          resourceId={node.id}
          storeInstanceId={hostWindowId ? `${hostWindowId}:${node.id}` : `learning-hub:${node.id}`}
          onTitleChange={handleTitleChange}
          isActive={isActive}
          focusOnActive={focusOnActive}
          onSaveStateChange={handleSaveStateChange}
          className="h-full"
        />
      );
    }
    const ContentView = Object.hasOwn(CONTENT_VIEWS, resolvedType) ? CONTENT_VIEWS[resolvedType]?.() : undefined;
    if (!ContentView) {
      return (
        <div className="flex items-center justify-center h-full text-muted-foreground" role="alert">
          {t('error.unsupportedType', { type: resolvedType })}
        </div>
      );
    }
    return <ContentView {...commonProps} />;
  }, [node, commonProps, resolvedType, isActive, focusOnActive, hostWindowId, handleTitleChange, handleSaveStateChange, t]);

  // 加载状态（spinner 延迟显示，快速加载不闪烁）
  if (isLoading) {
    return (
      <div className={cn('flex h-full min-h-0 flex-col overflow-hidden bg-background', className)}>
        <PanelLoading label={t('common:loading')} />
      </div>
    );
  }

  // 错误状态
  if (error || typeMismatch || !node || !commonProps) {
    return (
      <div
        className={cn('flex h-full min-h-0 flex-col items-center justify-center gap-4 overflow-hidden bg-background', className)}
        role="alert"
      >
        <WarningCircle size={48} className="text-destructive" aria-hidden="true" />
        <p className="text-destructive text-center">
          {error || typeMismatch || t('error.resourceNotFound')}
        </p>
        <div className="flex items-center gap-2">
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => setLocalReloadNonce((n) => n + 1)}
            className="gap-1.5 [@media(pointer:coarse)]:!min-h-11"
          >
            <ArrowClockwise size={14} aria-hidden="true" />
            {t('common:reload')}
          </DsButton>
          {onClose && (
            <DsButton variant="ghost" size="sm" className="[@media(pointer:coarse)]:!min-h-11" onClick={onClose}>
              {t('common:close')}
            </DsButton>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={cn('flex flex-col h-full min-h-0 overflow-hidden bg-background', className)}>
      <Suspense fallback={<PanelLoading label={t('common:loading')} />}>
        {/* resetKey：切换到其他资源/类型时自动清除上一个视图的崩溃状态；
            onClose：移动端崩溃兜底页的返回出路（关闭当前标签页） */}
        <AppContentErrorBoundary
          resourceType={resolvedType}
          resetKey={`${node.id}:${resolvedType}`}
          onClose={hasOnClose ? handleClose : undefined}
        >
          {contentView}
        </AppContentErrorBoundary>
      </Suspense>
    </div>
  );
};

export default UnifiedAppPanel;

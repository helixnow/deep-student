import React, { Suspense, useMemo } from 'react';
import { ViewLayerRenderer, type ViewLayerRendererProps } from '@/app/components/ViewLayerRenderer';
import { MobilePageScaffold, useMobileHeader } from '@/components/layout';
import { DsButton } from '@/components/ui/DsButton';
import type { ShellView, ShellViewContribution, ShellViewProps } from '@/ui-kernel/contracts/shell';

interface CommunityPluginMobileHeaderProps {
  viewId: string;
  title: string;
  onBack: () => void;
  refineLabel?: string;
  onRefine?: () => void;
}

const CommunityPluginMobileHeader: React.FC<CommunityPluginMobileHeaderProps> = ({
  viewId,
  title,
  onBack,
  refineLabel,
  onRefine,
}) => {
  const rightActions = useMemo(() => {
    if (!onRefine || !refineLabel) return undefined;
    return (
      <DsButton
        variant="ghost"
        size="sm"
        data-testid="workshop-refine-with-ai"
        onClick={onRefine}
        className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15"
      >
        {refineLabel}
      </DsButton>
    );
  }, [onRefine, refineLabel]);

  useMobileHeader(
    viewId,
    {
      title,
      showBackArrow: true,
      showMenu: true,
      onMenuClick: onBack,
      rightActions,
    },
    [title, onBack, rightActions],
    true,
  );

  return null;
};

/**
 * Keep children identity stable just as the original memoized App contents did.
 *
 * W38: 宿主把 `resolveShellViewComponent(entry)` 的结果经 `component` 传入（普通视图与
 * W17 的 `load()` 懒视图都归一成组件，同一 `load` 恒等）。插件目录因此不引用宿主或
 * SDK 运行时；不传 `component` 的旧用法（测试/急切条目）仍落到 `entry.component`。
 * 宿主提供 Suspense fallback，但边界位于层的显隐容器内，避免隐藏视图 pending 时覆盖当前页。
 */
export function RegisteredViewLayer({
  entry,
  component,
  content,
  suspenseFallback,
  footerOverlay,
  mobileScaffold = false,
  mobileHeaderElement,
  mobileHeaderTitle,
  onMobileBack,
  workshopQuickBarAriaLabel,
  workshopBadgeLabel,
  workshopRefineLabel,
  onWorkshopRefine,
  ...props
}: Omit<ViewLayerRendererProps, 'children'> & {
  entry: ShellViewContribution;
  /** 宿主已解析的组件；省略时使用急切条目的 `component`。 */
  component?: React.ComponentType<ShellViewProps>;
  content?: React.ReactNode;
  suspenseFallback?: React.ReactNode;
  footerOverlay?: React.ReactNode;
  mobileScaffold?: boolean;
  mobileHeaderElement?: React.ReactNode;
  mobileHeaderTitle?: string;
  onMobileBack?: () => void;
  workshopQuickBarAriaLabel?: string;
  workshopBadgeLabel?: string;
  workshopRefineLabel?: string;
  onWorkshopRefine?: () => void;
}) {
  const Component = component ?? (entry as ShellView).component;
  const children = useMemo(() => {
    const body = suspenseFallback === undefined
      ? <Component content={content} />
      : <Suspense fallback={suspenseFallback}><Component content={content} /></Suspense>;
    const resolvedFooterOverlay =
      footerOverlay ??
      (!mobileScaffold && onWorkshopRefine && workshopRefineLabel ? (
        <div
          aria-label={workshopQuickBarAriaLabel}
          className="fixed bottom-5 right-6 z-30 flex items-center gap-2 rounded-full border border-border/70 bg-background/95 px-3 py-1.5 text-xs shadow-sm backdrop-blur"
        >
          <span className="text-muted-foreground">{workshopBadgeLabel}</span>
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="workshop-refine-with-ai"
            onClick={onWorkshopRefine}
            className="rounded-full bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
          >
            {workshopRefineLabel}
          </DsButton>
        </div>
      ) : undefined);
    const wrapped = resolvedFooterOverlay ? (
      <div className="relative h-full min-h-0 flex-1 overflow-auto pb-16">
        {body}
        {resolvedFooterOverlay}
      </div>
    ) : body;
    if (!mobileScaffold) return wrapped;
    const resolvedMobileHeader =
      mobileHeaderElement ??
      (mobileHeaderTitle && onMobileBack ? (
        <CommunityPluginMobileHeader
          viewId={entry.id}
          title={mobileHeaderTitle}
          onBack={onMobileBack}
          refineLabel={onWorkshopRefine ? workshopRefineLabel : undefined}
          onRefine={onWorkshopRefine}
        />
      ) : undefined);
    return (
      <>
        {resolvedMobileHeader}
        <MobilePageScaffold>
          <div className="h-full min-h-0 overflow-auto">{wrapped}</div>
        </MobilePageScaffold>
      </>
    );
  }, [
    Component,
    content,
    entry.id,
    footerOverlay,
    mobileHeaderElement,
    mobileHeaderTitle,
    mobileScaffold,
    onMobileBack,
    onWorkshopRefine,
    suspenseFallback,
    workshopBadgeLabel,
    workshopQuickBarAriaLabel,
    workshopRefineLabel,
  ]);
  // ViewLayerRenderer already isolates errors for every view, including community ones.
  return <ViewLayerRenderer {...props}>{children}</ViewLayerRenderer>;
}

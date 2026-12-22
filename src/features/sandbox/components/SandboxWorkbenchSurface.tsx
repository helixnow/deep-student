import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowsInSimple, ArrowsOutSimple, DotsThree, FolderSimplePlus, Layout, ListDashes, Monitor, DeviceMobile, DeviceTablet, SidebarSimple, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';

import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';

import { AppMenu, AppMenuContent, AppMenuGroup, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { HtmlSandboxPreview } from '@/components/previews/HtmlSandboxPreview';
import { InteractiveHtmlCanvas } from '@/components/previews/InteractiveHtmlCanvas';
import { stripSandboxRunRuntimeGuard } from '@/components/previews/chatHtmlPreviewDocument';
import {
  getArtifactRenderer,
  subscribeArtifactRendererRegistry,
} from '@/components/previews/artifactRendererRegistry';
import {
  hasLiveWidgetModelState,
  hasMeaningfulModelContent,
} from '@/components/previews/pinnedArtifactContextBridge';
import { subscribeWidgetLocalState } from '@/components/previews/widgetLocalState';
import { usePinnedArtifactStore } from '@/stores/pinnedArtifactStore';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';

import {
  createStarterHtmlCanvasInput,
  launchSandboxWorkbench,
} from '../launchSandboxWorkbench';
import {
  adjustSandboxRuntimeErrorLine,
  requestSandboxHtmlPatch,
} from '../requestSandboxHtmlPatch';
import {
  readPersistedSandboxDraft,
  selectSandboxWorkbenchOwnerState,
  useSandboxWorkbenchStore,
  type SandboxSessionRevisionState,
} from '../store/useSandboxWorkbenchStore';
import { SandboxToolbar } from './SandboxToolbar';
import type { SandboxOwnerKey, SandboxViewportPreset } from '../types';
import './SandboxWorkbenchSurface.css';

export interface CanvasScrollPosition {
  sessionId: string;
  version: number;
  preset: SandboxViewportPreset;
  top: number;
  left: number;
}

export interface SandboxWorkbenchSurfaceProps {
  embedded?: boolean;
  fullView?: boolean;
  onToggleFullView?: () => void;
  /** Undefined for a standalone toolbar. Null while the window mounts or detaches its own toolbar. */
  toolbarHost?: HTMLElement | null;
  leadingAction?: React.ReactNode;
  scrollPosition?: React.MutableRefObject<CanvasScrollPosition | null>;
  className?: string;
  onClose?: () => void;
  ownerKey?: SandboxOwnerKey;
  /**
   * 隐藏自绘的 SandboxToolbar。
   * 独立视图形态下移动端已有统一顶栏（UnifiedMobileHeader），学习桌面已有外部窗口标题栏，
   * 再渲染 SandboxToolbar 会形成第二条顶栏。
   */
  hideToolbar?: boolean;
  /**
   * 隐藏预览内容区顶栏中的重复标题（由外部窗口标题栏承载时使用）。
   */
  hideTitle?: boolean;
  /**
   * 隐藏内部检查器开关（宿主全局顶栏或移动端统一顶栏已承载时使用）。
   */
  hideInspectorToggle?: boolean;
}

const viewportClasses: Record<'desktop' | 'tablet' | 'mobile', string> = {
  desktop: 'max-w-none',
  tablet: 'max-w-[900px]',
  mobile: 'max-w-[390px]',
};

export function SandboxWorkbenchSurface({
  embedded = false,
  fullView = false,
  toolbarHost,
  leadingAction,
  scrollPosition,
  onToggleFullView,
  className,
  onClose,
  ownerKey,
  hideToolbar = false,
  hideTitle = false,
  hideInspectorToggle = false,
}: SandboxWorkbenchSurfaceProps) {
  const { t, i18n } = useTranslation('workbench');
  const { isSmallScreen } = useBreakpoint();
  const inChat = embedded && !hideToolbar;
  const activeSession = useSandboxWorkbenchStore((state) =>
    ownerKey ? selectSandboxWorkbenchOwnerState(state, ownerKey).activeSession : state.activeSession,
  );
  const isOpen = useSandboxWorkbenchStore((state) =>
    ownerKey ? selectSandboxWorkbenchOwnerState(state, ownerKey).isOpen : state.isOpen,
  );
  const inspectorOpen = useSandboxWorkbenchStore((state) =>
    ownerKey ? selectSandboxWorkbenchOwnerState(state, ownerKey).inspectorOpen : state.inspectorOpen,
  );
  const viewportPreset = useSandboxWorkbenchStore((state) =>
    ownerKey
      ? selectSandboxWorkbenchOwnerState(state, ownerKey).viewportPreset
      : state.viewportPreset,
  );
  const activeOwnerKey = useSandboxWorkbenchStore((state) => state.activeOwnerKey);
  const effectiveOwnerKey = ownerKey?.trim() || activeOwnerKey;
  const sessionRevisionsByOwner = useSandboxWorkbenchStore(
    (state) => state.sessionRevisionsByOwner,
  );
  const closeSession = useSandboxWorkbenchStore((state) => state.closeSession);
  const openWorkbench = useSandboxWorkbenchStore((state) => state.openWorkbench);
  const closeWorkbench = useSandboxWorkbenchStore((state) => state.closeWorkbench);
  const commitSessionRevision = useSandboxWorkbenchStore((state) => state.commitSessionRevision);
  const selectSessionRevision = useSandboxWorkbenchStore((state) => state.selectSessionRevision);
  const resetSessionDraft = useSandboxWorkbenchStore((state) => state.resetSessionDraft);
  const restoreSessionSnapshot = useSandboxWorkbenchStore((state) => state.restoreSessionSnapshot);
  const restorePersistedDraft = useSandboxWorkbenchStore((state) => state.restorePersistedDraft);
  const setInspectorOpen = useSandboxWorkbenchStore((state) => state.setInspectorOpen);
  const setViewportPreset = useSandboxWorkbenchStore((state) => state.setViewportPreset);

  const resolvedLanguage = i18n?.resolvedLanguage || i18n?.language || '';
  const isEnglish = resolvedLanguage.startsWith('en');

  const [runtimeError, setRuntimeError] = useState<{
    message: string;
    lineno: number;
    colno: number;
  } | null>(null);
  const [runtimeReady, setRuntimeReady] = useState(false);
  const [canvasSyncKey, setCanvasSyncKey] = useState(0);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [preResetSnapshot, setPreResetSnapshot] = useState<{
    revState: SandboxSessionRevisionState;
    content: string;
  } | null>(null);
  const didAttemptAutoRestoreRef = useRef(false);

  useEffect(() => {
    setResetConfirmOpen(false);
    setPreResetSnapshot(null);
  }, [activeSession?.id]);

  useEffect(() => {
    if (didAttemptAutoRestoreRef.current) return;
    didAttemptAutoRestoreRef.current = true;
    if (activeSession || embedded) return;
    const draft = readPersistedSandboxDraft();
    if (draft && !draft.dismissed) {
      restorePersistedDraft(ownerKey);
    }
  }, [activeSession, embedded, ownerKey, restorePersistedDraft]);

  // Owner and chat associations are for context injection. Only an explicit pin
  // belongs to the displayed document and may receive edits or saves.
  const pinnedRecord = usePinnedArtifactStore((state) =>
    activeSession?.artifactId ? state.recordsById[activeSession.artifactId] ?? null : null,
  );

  const selectArtifactVersion = usePinnedArtifactStore((state) => state.selectArtifactVersion);
  const applyPatchToArtifact = usePinnedArtifactStore((state) => state.applyPatchToArtifact);
  const saveArtifactToStudySpace = usePinnedArtifactStore(
    (state) => state.saveArtifactToStudySpace,
  );

  const [registryTick, setRegistryTick] = useState(0);
  useEffect(() => {
    return subscribeArtifactRendererRegistry(() => {
      setRegistryTick((v) => v + 1);
    });
  }, []);

  const sessionRevisionState = sessionRevisionsByOwner[effectiveOwnerKey];

  const revisions = useMemo(() => {
    if (pinnedRecord && pinnedRecord.revisions.length > 0) {
      return pinnedRecord.revisions;
    }
    if (sessionRevisionState && sessionRevisionState.revisions.length > 0) {
      return sessionRevisionState.revisions;
    }
    if (activeSession) {
      return [
        {
          version: 1,
          content: activeSession.content,
          createdAt: activeSession.createdAt,
        },
      ];
    }
    return [];
  }, [pinnedRecord, sessionRevisionState, activeSession]);

  const activeVersion = pinnedRecord?.activeVersion ?? sessionRevisionState?.activeVersion ?? 1;
  const activeRevision = useMemo(
    () =>
      revisions.find((rev) => rev.version === activeVersion) ??
      revisions[revisions.length - 1] ??
      null,
    [revisions, activeVersion],
  );

  const effectiveContent = stripSandboxRunRuntimeGuard(
    activeRevision?.content ?? activeSession?.content ?? '',
  );
  const initialDraftContent = sessionRevisionState?.initialContent ?? revisions[0]?.content ?? effectiveContent;
  const canResetDraft =
    !pinnedRecord &&
    (revisions.length > 1 ||
      effectiveContent !== initialDraftContent ||
      runtimeError !== null);
  const effectiveKind = pinnedRecord?.kind ?? activeSession?.artifactKind;
  const useInteractiveHtmlCanvas =
    activeSession?.mode === 'sandbox-run' &&
    (effectiveKind === 'html' || activeSession.language.toLowerCase().startsWith('html'));
  const effectiveWidgetId =
    pinnedRecord?.widgetId ??
    activeSession?.widgetId ??
    pinnedRecord?.artifactId ??
    activeSession?.id ??
    '';
  const effectiveTitle = pinnedRecord?.title || activeSession?.title || t('sandbox.title');

  const [hasSyncedWidgetState, setHasSyncedWidgetState] = useState<boolean>(() =>
    effectiveWidgetId
      ? hasLiveWidgetModelState({ widgetId: effectiveWidgetId, source: effectiveContent })
      : false,
  );

  useEffect(() => {
    if (!effectiveWidgetId) {
      setHasSyncedWidgetState(false);
      return undefined;
    }
    setHasSyncedWidgetState(
      hasLiveWidgetModelState({ widgetId: effectiveWidgetId, source: effectiveContent }),
    );
    return subscribeWidgetLocalState(
      { widgetId: effectiveWidgetId, source: effectiveContent },
      (snapshot) => {
        setHasSyncedWidgetState(hasMeaningfulModelContent(snapshot?.modelContent));
      },
    );
  }, [effectiveWidgetId, effectiveContent]);

  // Saves to a group update its shared pin list. Independent notes and other
  // groups should remain available when the user changes documents mid-save.
  const groupId = pinnedRecord?.groupId ?? activeSession?.groupId;
  const saveTarget = groupId ? `group:${groupId}` : `canvas:${activeSession?.id}`;
  const [pendingSaves, setPendingSaves] = useState<Set<string>>(() => new Set());
  const savingToSpace = pendingSaves.has(saveTarget);

  const handleSaveToSpace = useCallback(async () => {
    if (!activeSession || savingToSpace) return;
    setPendingSaves((pending) => new Set(pending).add(saveTarget));
    try {
      const result = await saveArtifactToStudySpace({
        artifactId: pinnedRecord?.artifactId ?? activeSession.artifactId,
        title: effectiveTitle,
        kind: effectiveKind ?? 'html',
        language: pinnedRecord?.language ?? activeSession.language,
        content: effectiveContent,
        sessionId: pinnedRecord?.sessionId ?? activeSession.sessionId,
        groupId,
      });
      try {
        showGlobalNotification(
          'success',
          result.pinnedToGroup ? t('sandbox.savedToSpace') : t('sandbox.savedAsNote'),
        );
      } catch {
        // ignore notification errors in headless environments
      }
    } catch (error) {
      const message = getErrorMessage(error);
      try {
        showGlobalNotification('error', t('sandbox.saveFailed', { message }));
      } catch {
        // ignore notification errors in headless environments
      }
    } finally {
      setPendingSaves((pending) => {
        const remaining = new Set(pending);
        remaining.delete(saveTarget);
        return remaining;
      });
    }
  }, [
    activeSession,
    effectiveContent,
    effectiveKind,
    effectiveTitle,
    groupId,
    pinnedRecord,
    saveArtifactToStudySpace,
    saveTarget,
    savingToSpace,
    t,
  ]);

  const handleClose = useCallback(() => {
    onClose?.();
    closeWorkbench(ownerKey);
  }, [closeWorkbench, onClose, ownerKey]);

  const handleClear = useCallback(() => {
    closeSession(ownerKey);
  }, [closeSession, ownerKey]);

  const handleToggleInspector = useCallback(() => {
    setInspectorOpen(!inspectorOpen, ownerKey);
  }, [inspectorOpen, ownerKey, setInspectorOpen]);

  const rootRef = useRef<HTMLElement | null>(null);
  const dockedInspector = !inChat && inspectorOpen;
  const hasActiveSession = activeSession !== null;
  useEffect(() => {
    if (!isSmallScreen || !dockedInspector || !hasActiveSession) return;
    return registerBackHandler(() => {
      const el = rootRef.current;
      if (!el || !el.isConnected) return false;
      if (el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      setInspectorOpen(false, ownerKey);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isSmallScreen, dockedInspector, hasActiveSession, ownerKey, setInspectorOpen]);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const splitScroll = useRef<{ top: number; left: number } | null>(null);

  // A wider canvas may fit without scrolling. Preserve the split reading position
  // before the browser clamps its scroll offset to zero.
  const toggleFullView = () => {
    const viewport = scrollViewportRef.current;
    if (!fullView && viewport) {
      splitScroll.current = { top: viewport.scrollTop, left: viewport.scrollLeft };
    }
    onToggleFullView?.();
  };

  useLayoutEffect(() => {
    const viewport = scrollViewportRef.current;
    if (fullView || !viewport || !splitScroll.current) return;
    viewport.scrollTop = splitScroll.current.top;
    viewport.scrollLeft = splitScroll.current.left;
    splitScroll.current = null;
  }, [fullView]);

  const prevViewportRef = useRef<string | null>(null);
  const prevSessionStampRef = useRef<{ id: string; updatedAt: number } | null>(null);
  const [layoutRemeasureTick, setLayoutRemeasureTick] = useState(0);
  const effectiveContentRef = useRef(effectiveContent);
  effectiveContentRef.current = effectiveContent;

  const handleRequestPatch = useCallback(
    (instruction: string, currentHtml: string) =>
      requestSandboxHtmlPatch(instruction, currentHtml, { isEnglish }),
    [isEnglish],
  );

  const previewVisible = embedded || isOpen;
  const mobileLayout = !inChat && isSmallScreen;
  useLayoutEffect(() => {
    setRuntimeReady(false);
    setRuntimeError(null);
  }, [activeSession?.id, activeVersion, canvasSyncKey, useInteractiveHtmlCanvas, previewVisible, mobileLayout]);

  // The host can unmount a collapsed canvas. Remember only this window's
  // current document and restore it only at the same revision and preview size.
  const sessionId = activeSession?.id;
  useLayoutEffect(() => {
    if (!scrollPosition || !sessionId) return;
    const viewport = scrollViewportRef.current;
    return () => {
      if (!viewport) return;
      scrollPosition.current = {
        sessionId, version: activeVersion, preset: viewportPreset,
        top: splitScroll.current?.top ?? viewport.scrollTop,
        left: splitScroll.current?.left ?? viewport.scrollLeft,
      };
    };
  }, [scrollPosition, sessionId, activeVersion, viewportPreset]);

  const resetPreviewScroll = useCallback(() => {
    splitScroll.current = null;
    if (scrollViewportRef.current) {
      const saved = scrollPosition?.current;
      const restore = saved && saved.sessionId === sessionId &&
        saved.version === activeVersion && saved.preset === viewportPreset;
      scrollViewportRef.current.scrollTop = restore ? saved.top : 0;
      scrollViewportRef.current.scrollLeft = restore ? saved.left : 0;
    }
    if (canvasRef.current) {
      canvasRef.current.scrollTop = 0;
      canvasRef.current.scrollLeft = 0;
    }
  }, [scrollPosition, sessionId, activeVersion, viewportPreset]);

  useEffect(() => {
    resetPreviewScroll();
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(resetPreviewScroll)
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf);
      }
    };
  }, [viewportPreset, dockedInspector, activeSession?.id, activeVersion, resetPreviewScroll]);

  useEventRegistry(
    [
      {
        target: 'window',
        type: 'message',
        listener: (rawEvent) => {
          const event = rawEvent as MessageEvent;
          const payload = event.data as
            | { source?: unknown; type?: unknown; canvasId?: unknown; message?: unknown; lineno?: unknown; colno?: unknown }
            | null
            | undefined;
          const isReady = payload?.type === 'ds-canvas-ready';
          const isError = payload?.source === 'ds-sandbox-runtime' && payload.type === 'runtime-error';
          if (!isReady && !isError) return;
          const frame = canvasRef.current?.querySelector('iframe.interactive-html-canvas-frame');
          if (
            !(frame instanceof HTMLIFrameElement) ||
            !frame.contentWindow ||
            event.source !== frame.contentWindow
          ) return;
          if (isReady) {
            const canvasId = frame.closest('[data-canvas-id]')?.getAttribute('data-canvas-id');
            if (payload.canvasId !== undefined && payload.canvasId !== canvasId) return;
            setRuntimeReady(true);
            return;
          }
          const rawLineno =
            typeof payload.lineno === 'number' && Number.isFinite(payload.lineno)
              ? payload.lineno
              : 0;
          const adjustedLineno = adjustSandboxRuntimeErrorLine(
            rawLineno,
            effectiveContentRef.current,
            frame.getAttribute('srcdoc'),
          );
          setRuntimeError({
            message: typeof payload.message === 'string' && payload.message.trim()
              ? payload.message
              : (isEnglish ? 'Unknown script runtime error' : '未知脚本运行错误'),
            lineno: adjustedLineno,
            colno: typeof payload.colno === 'number' && Number.isFinite(payload.colno)
              ? payload.colno
              : 0,
          });
        },
      },
    ],
    [isEnglish],
  );

  useEffect(() => {
    const prev = prevViewportRef.current;
    prevViewportRef.current = viewportPreset;
    const el = canvasRef.current;
    if (!el || prev === null || prev === viewportPreset) return;
    el.removeAttribute('data-sandbox-viewport-pulse');
    void el.offsetWidth;
    el.setAttribute('data-sandbox-viewport-pulse', '');
    const timer = window.setTimeout(
      () => el.removeAttribute('data-sandbox-viewport-pulse'),
      400,
    );
    return () => window.clearTimeout(timer);
  }, [viewportPreset]);

  useEffect(() => {
    const prev = prevSessionStampRef.current;
    prevSessionStampRef.current = activeSession
      ? { id: activeSession.id, updatedAt: activeSession.updatedAt }
      : null;
    const el = canvasRef.current;
    if (
      !el ||
      !activeSession ||
      !prev ||
      prev.id !== activeSession.id ||
      prev.updatedAt === activeSession.updatedAt
    ) {
      return;
    }
    el.removeAttribute('data-sandbox-refresh-flash');
    void el.offsetWidth;
    el.setAttribute('data-sandbox-refresh-flash', '');
    const timer = window.setTimeout(
      () => el.removeAttribute('data-sandbox-refresh-flash'),
      700,
    );
    return () => window.clearTimeout(timer);
  }, [activeSession]);

  const subtitle = activeSession
    ? `${activeSession.language.toUpperCase()} · ${
        pinnedRecord || useInteractiveHtmlCanvas ? t('sandbox.pinnedCanvas') : t('sandbox.safePreview')
      }`
    : t('sandbox.emptyHint');

  const lineCount = useMemo(() => {
    if (!effectiveContent) return 0;
    return effectiveContent.split(/\r\n|\r|\n/).length;
  }, [effectiveContent]);

  const charCount = effectiveContent.length;

  const customRenderer = useMemo(() => {
    void registryTick;
    if (effectiveKind === 'openui' || effectiveKind === 'generative-ui') {
      return getArtifactRenderer(effectiveKind);
    }
    return null;
  }, [effectiveKind, registryTick]);

  const sessionForInspector = useMemo(
    () =>
      activeSession
        ? {
            ...activeSession,
            title: effectiveTitle,
            content: effectiveContent,
          }
        : null,
    [activeSession, effectiveContent, effectiveTitle],
  );

  if (!activeSession) {
    if (embedded) {
      return null;
    }

    const restorableDraft = readPersistedSandboxDraft();

    return (
      <section
        className={cn(
          'flex h-full min-h-0 flex-col bg-[color:var(--shell-workspace-panel)]',
          className,
        )}
      >
        {!hideToolbar && (
          <SandboxToolbar
            title={t('sandbox.title')}
            subtitle={subtitle}
            inspectorOpen={inspectorOpen}
            onToggleInspector={handleToggleInspector}
            onClose={handleClose}
            hideInspectorToggle
          />
        )}
        <div className="flex flex-1 items-center justify-center px-6 py-10">
          <div className="w-full max-w-3xl space-y-4 rounded-3xl border border-dashed border-border/35 bg-card/60 p-8 text-center">
            <p className="text-sm text-muted-foreground">{t('sandbox.emptyHint')}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <DsButton
                type="button"
                variant="primary"
                size="sm"
                data-testid="sandbox-create-starter-button"
                onClick={() =>
                  launchSandboxWorkbench(
                    createStarterHtmlCanvasInput(resolvedLanguage || undefined),
                    ownerKey,
                  )
                }
              >
                {t('sandbox.createStarterCanvas', {
                  defaultValue: isEnglish
                    ? 'New HTML Canvas'
                    : '新建 HTML 画布',
                })}
              </DsButton>
              {restorableDraft && (
                <DsButton
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="sandbox-restore-draft-button"
                  onClick={() => {
                    restorePersistedDraft(ownerKey);
                  }}
                >
                  {t('sandbox.restoreLastDraft', {
                    defaultValue: isEnglish ? 'Restore last draft' : '恢复上次草稿',
                  })}
                </DsButton>
              )}
            </div>
            {isSmallScreen && (
              <p className="mt-2 text-xs text-muted-foreground/70">{t('sandbox.mobileHint')}</p>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (!isOpen && !embedded) {
    return (
      <section
        className={cn(
          'flex h-full min-h-0 flex-col bg-[color:var(--shell-workspace-panel)]',
          className,
        )}
      >
        {!hideToolbar && (
          <SandboxToolbar
            title={effectiveTitle}
            meta={t('sandbox.closed')}
            inspectorOpen={inspectorOpen}
            onToggleInspector={handleToggleInspector}
            onClose={handleClose}
            hideInspectorToggle
          />
        )}
        <div className="flex flex-1 items-center justify-center px-6 py-10">
          <div className="flex flex-col items-center gap-4">
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={() => openWorkbench(ownerKey)}
              aria-label={t('sandbox.open')}
              title={t('sandbox.open')}
              data-wb-blur-surface
              className="!h-12 !w-12 rounded-2xl border border-border/35 bg-background/90 text-muted-foreground shadow-[var(--shadow-shell-soft)] backdrop-blur-md hover:bg-background hover:text-foreground"
            >
              <SidebarSimple size={18} />
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              onClick={handleClear}
              className="!h-auto rounded-full border border-border/35 px-3 py-1.5 text-sm font-normal text-muted-foreground transition-colors hover:bg-foreground/5"
            >
              {t('sandbox.clearSession')}
            </DsButton>
          </div>
        </div>
      </section>
    );
  }

  const documentCanvas = inChat && (effectiveKind === 'generative-ui' || effectiveKind === 'openui');
  const saveLabel = savingToSpace ? t('sandbox.savingToSpace') : t('sandbox.saveToSpace');
  const inspectLabel = inspectorOpen ? t('sandbox.closeInspector') : t('sandbox.openInspector');
  const layoutLabel = fullView ? t('sandbox.splitView') : t('sandbox.fullView');
  const iconClass = '!h-8 !w-8 !rounded-full !p-0 text-foreground/80 hover:bg-muted hover:text-foreground';
  const inspectorSession = sessionForInspector ?? activeSession;
  const inspectorSourceTypeLabel = documentCanvas
    ? t('sandbox.chatAnswer')
    : inspectorSession.sourceType === 'chat-code-block'
    ? t('sandbox.codeBlock')
    : inspectorSession.sourceType;
  const inspectorModeLabel = inspectorSession.mode === 'safe-preview'
    ? t('sandbox.safePreview')
    : t('sandbox.running');

  const inspectorShell = (
    <aside
      data-testid="sandbox-inspector-panel"
      className={[
        'flex min-w-0 flex-col',
        inChat
          ? 'max-h-[65dvh]'
          : isSmallScreen
            ? 'h-auto max-h-[45dvh] border-t border-border'
            : 'h-full border-l border-border',
      ].join(' ')}
    >
      <div className="px-4 pt-3 pb-1">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            {inChat ? t('sandbox.canvasInfo') : t('sandbox.inspector')}
          </h2>
          {inChat && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className={iconClass}
              onClick={handleToggleInspector}
              aria-label={inspectLabel}
              title={inspectLabel}
            >
              <X size={15} />
            </DsButton>
          )}
        </div>
      </div>
      <CustomScrollArea
        className={inChat ? 'min-h-0' : 'min-h-0 flex-1'}
        viewportClassName="px-4 pb-4 pt-2 text-sm text-muted-foreground"
      >
        <div className="space-y-4">
          <div>
            <p className="text-sm text-muted-foreground">{t('sandbox.source')}</p>
            <div className="mt-1.5 flex items-start justify-between gap-3 text-sm">
              <span className="min-w-0 break-words text-foreground">{inspectorSourceTypeLabel}</span>
              <span className="shrink-0">{inspectorModeLabel}</span>
            </div>
            {inspectorSession.sourceMessageId && (
              <details className="mt-1.5 text-xs">
                <summary className="cursor-pointer">{t('sandbox.messageId')}</summary>
                <span className="break-all select-text">{inspectorSession.sourceMessageId}</span>
              </details>
            )}
          </div>
          <div>
            <p className="text-sm text-muted-foreground">{t('sandbox.stats')}</p>
            <dl className="mt-2 space-y-2 text-sm [&_dd]:text-foreground [&_dd]:tabular-nums">
              <div className="flex items-center justify-between gap-4">
                <dt>{t('sandbox.language')}</dt>
                <dd className="text-foreground">{inspectorSession.language}</dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt>{t('sandbox.lines')}</dt>
                <dd className="text-foreground">{lineCount}</dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt>{t('sandbox.characters')}</dt>
                <dd className="text-foreground">{charCount}</dd>
              </div>
            </dl>
          </div>

          <div
            data-testid="sandbox-inspector-security-notice"
            className="border-t border-border/50 pt-3 text-xs leading-5 text-muted-foreground"
          >
            {useInteractiveHtmlCanvas
              ? isEnglish
                ? 'Script execution enabled (allow-scripts · no same-origin permission).'
                : '脚本执行已启用（allow-scripts · 无同源权限）。'
              : t('sandbox.iframeNotice')}
          </div>
        </div>
      </CustomScrollArea>
    </aside>
  );

  const artifactBar = (
    <header
      className={cn(
        'relative z-20 flex shrink-0 items-center justify-between gap-2 border-b border-border/35',
        toolbarHost
          ? 'sandbox-chat-toolbar h-full w-full border-b-0 pl-2 pr-0'
          : inChat
            ? 'sandbox-chat-toolbar min-h-11 bg-background px-2 py-1'
            : 'flex-wrap bg-[color:var(--shell-workspace-panel)] px-4 py-2.5',
      )}
      data-testid="sandbox-artifact-header"
    >
      <div
        className={
          inChat ? 'flex min-w-0 items-center gap-2 pl-2' : 'flex min-w-0 flex-wrap items-center gap-2'
        }
      >
        {inChat && leadingAction}
        {(!inChat || useInteractiveHtmlCanvas || hasSyncedWidgetState) && (
          <span
            data-testid="sandbox-artifact-status-dot"
            className={cn(
              'h-1.5 w-1.5 shrink-0 rounded-full',
              hasSyncedWidgetState ? 'bg-[hsl(var(--success))]' : 'bg-primary',
            )}
            aria-hidden="true"
          />
        )}
        {!hideTitle && (hideToolbar || inChat) && (
          <h2
            className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground"
            title={effectiveTitle}
          >
            {documentCanvas && <Layout size={16} className="shrink-0 text-muted-foreground" aria-hidden />}
            <span className="truncate" data-testid="sandbox-artifact-title">
              {effectiveKind === 'generative-ui' ? t('sandbox.canvas') : effectiveTitle}
            </span>
          </h2>
        )}
        {useInteractiveHtmlCanvas && (
          <span
            data-testid="sandbox-runtime-status-badge"
            className={cn(
              'rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums',
              runtimeError
                ? 'border-destructive/45 bg-destructive/10 text-destructive'
                : runtimeReady
                  ? 'border-[hsl(var(--success)/0.35)] bg-[hsl(var(--success)/0.1)] text-foreground'
                  : 'border-border/35 bg-muted/20 text-muted-foreground',
            )}
          >
            {runtimeError
              ? isEnglish
                ? 'Script error'
                : '脚本错误'
              : !runtimeReady
                ? `${isEnglish ? 'Loading' : '加载中'} · v${activeVersion}`
                : isEnglish
                  ? `Running · v${activeVersion}`
                  : `已运行 · v${activeVersion}`}
          </span>
        )}
        {hasSyncedWidgetState && (
          <span
            className="rounded-full border border-border/35 bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground"
            data-testid="sandbox-state-synced-badge"
          >
            {t('sandbox.stateSynced')}
          </span>
        )}
        {(!inChat || revisions.length > 1) && (
          <div
            className="flex min-w-0 items-center gap-1 overflow-x-auto"
            role="group"
            aria-label={t('sandbox.versionHistory')}
            data-testid="sandbox-version-pills"
          >
            {revisions.map((rev) => {
              const isCurrent = rev.version === activeVersion;
              return (
                <DsButton
                  key={rev.version}
                  variant="ghost"
                  size="sm"
                  data-testid={`sandbox-version-pill-v${rev.version}`}
                  aria-pressed={isCurrent}
                  onClick={() => {
                    if (isCurrent) return;
                    if (pinnedRecord) {
                      selectArtifactVersion(pinnedRecord.artifactId, rev.version);
                    } else {
                      selectSessionRevision(rev.version, ownerKey);
                    }
                  }}
                  className={cn(
                    '!h-auto rounded-full border px-2 py-0.5 font-mono text-xs font-normal tabular-nums transition-colors',
                    isCurrent
                      ? 'border-primary/40 bg-primary/10 text-foreground'
                      : 'border-border/35 bg-transparent text-muted-foreground hover:text-foreground',
                  )}
                >
                  v{rev.version}
                </DsButton>
              );
            })}
          </div>
        )}
      </div>

      <div className={inChat ? 'flex shrink-0 items-center gap-0.5' : 'flex flex-wrap items-center gap-1.5'}>
        {useInteractiveHtmlCanvas && !pinnedRecord && (
          <DsButton
            variant="ghost"
            size="sm"
            disabled={!canResetDraft}
            onClick={() => {
              setResetConfirmOpen((prev) => !prev);
            }}
            aria-expanded={resetConfirmOpen}
            data-testid="sandbox-reset-button"
            className="!h-auto gap-1 rounded-full border border-border/35 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-45 [@media(pointer:coarse)]:px-3.5"
          >
            <span>{isEnglish ? 'Reset' : '重置'}</span>
          </DsButton>
        )}
        {useInteractiveHtmlCanvas && !pinnedRecord && preResetSnapshot && !resetConfirmOpen && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => {
              setRuntimeError(null);
              restoreSessionSnapshot(preResetSnapshot, ownerKey);
              setPreResetSnapshot(null);
              setCanvasSyncKey((v) => v + 1);
            }}
            data-testid="sandbox-undo-reset-button"
            className="!h-auto gap-1 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/20 [@media(pointer:coarse)]:px-3.5"
          >
            <span>{isEnglish ? 'Reset to v1 · Undo' : '已重置为 v1 · 撤销重置'}</span>
          </DsButton>
        )}
        <DsButton
          variant="ghost"
          size="sm"
          disabled={savingToSpace}
          onClick={() => void handleSaveToSpace()}
          data-testid="sandbox-save-to-space-button"
          title={saveLabel}
          aria-label={saveLabel}
          className={
            inChat
              ? 'sandbox-chat-save !h-8 gap-1.5 !rounded-lg !px-2 text-sm font-normal'
              : '!h-auto gap-1 rounded-full border border-border/35 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 [@media(pointer:coarse)]:px-3.5'
          }
        >
          <FolderSimplePlus size={inChat ? 16 : 13} className="shrink-0" />
          <span>{saveLabel}</span>
        </DsButton>

        {inChat ? (
          <>
            {!hideInspectorToggle && (
              <Popover open={inspectorOpen} onOpenChange={(open) => setInspectorOpen(open, ownerKey)}>
                <PopoverTrigger asChild>
                  <DsButton
                    variant="ghost"
                    size="icon"
                    iconOnly
                    className={iconClass}
                    data-testid="sandbox-canvas-info"
                    aria-label={t('sandbox.canvasInfo')}
                    title={t('sandbox.canvasInfo')}
                  >
                    <ListDashes size={17} />
                  </DsButton>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  className="w-72 max-w-[calc(100vw-2rem)] overflow-y-auto !rounded-2xl !p-0"
                >
                  {inspectorShell}
                </PopoverContent>
              </Popover>
            )}
            <AppMenu>
              <AppMenuTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  className={iconClass}
                  title={t('filePreview.moreActions')}
                  aria-label={t('filePreview.moreActions')}
                  data-testid="sandbox-more-actions"
                >
                  <DotsThree size={18} weight="bold" />
                </DsButton>
              </AppMenuTrigger>
              <AppMenuContent align="end" width={216}>
                <AppMenuGroup label={t('sandbox.previewSize')}>
                  {(['desktop', 'tablet', 'mobile'] as const).map((preset) => {
                    const Icon = { desktop: Monitor, tablet: DeviceTablet, mobile: DeviceMobile }[preset];
                    return (
                      <AppMenuItem
                        key={preset}
                        checked={viewportPreset === preset}
                        icon={<Icon size={16} />}
                        onClick={() => setViewportPreset(preset, ownerKey)}
                      >
                        {t(`sandbox.${preset}`)}
                      </AppMenuItem>
                    );
                  })}
                </AppMenuGroup>
              </AppMenuContent>
            </AppMenu>
            {onToggleFullView && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className={iconClass}
                onClick={toggleFullView}
                title={layoutLabel}
                aria-label={layoutLabel}
                data-testid="sandbox-toggle-full-view"
              >
                {fullView ? <ArrowsInSimple size={16} /> : <ArrowsOutSimple size={16} />}
              </DsButton>
            )}
            {toolbarHost === undefined && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className={iconClass}
                onClick={handleClose}
                title={t('sandbox.close')}
                aria-label={t('sandbox.close')}
                data-testid="sandbox-close"
              >
                <X size={16} />
              </DsButton>
            )}
          </>
        ) : (
          <>
            {(['desktop', 'tablet', 'mobile'] as const).map((preset) => (
              <DsButton
                key={preset}
                variant="ghost"
                size="sm"
                onClick={() => setViewportPreset(preset, ownerKey)}
                className={cn(
                  '!h-auto rounded-full border px-2.5 py-1 text-xs font-medium transition-colors [@media(pointer:coarse)]:px-4',
                  viewportPreset === preset
                    ? 'border-primary/40 bg-primary/10 text-foreground'
                    : 'border-border/35 bg-transparent text-muted-foreground hover:text-foreground',
                )}
                aria-label={
                  preset === 'desktop'
                    ? t('sandbox.desktop')
                    : preset === 'tablet'
                      ? t('sandbox.tablet')
                      : t('sandbox.mobile')
                }
                title={
                  preset === 'desktop'
                    ? t('sandbox.desktop')
                    : preset === 'tablet'
                      ? t('sandbox.tablet')
                      : t('sandbox.mobile')
                }
              >
                {preset === 'desktop'
                  ? t('sandbox.desktopShort', '桌')
                  : preset === 'tablet'
                    ? t('sandbox.tabletShort', '平')
                    : t('sandbox.mobileShort', '手')}
              </DsButton>
            ))}
            {hideToolbar && !hideInspectorToggle && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={handleToggleInspector}
                title={inspectLabel}
                aria-label={inspectLabel}
                aria-pressed={inspectorOpen}
                className="!h-7 !w-7 !p-0"
              >
                <SidebarSimple size={15} />
              </DsButton>
            )}
          </>
        )}
      </div>
    </header>
  );
  const previewShell = (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {!inChat && artifactBar}

      {useInteractiveHtmlCanvas && !pinnedRecord && resetConfirmOpen && (
        <div
          data-testid="sandbox-reset-confirm-bar"
          role="alertdialog"
          aria-label={isEnglish ? 'Confirm reset' : '确认重置'}
          className="relative z-20 flex flex-wrap items-center justify-between gap-2 border-b border-warning/35 bg-warning/10 px-4 py-2 text-xs text-foreground"
        >
          <span>
            {isEnglish
              ? 'Reset to initial v1? Existing versions will be collapsed and can be undone.'
              : '确定重置回初始版本 v1 吗？当前历史版本将被收起，可随时撤销。'}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => {
                const snapshotRevState: SandboxSessionRevisionState = sessionRevisionState
                  ? {
                      initialContent: sessionRevisionState.initialContent,
                      activeVersion: sessionRevisionState.activeVersion,
                      revisions: sessionRevisionState.revisions.map((item) => ({ ...item })),
                    }
                  : {
                      initialContent: initialDraftContent,
                      activeVersion,
                      revisions: revisions.map((item) => ({ ...item })),
                    };
                setPreResetSnapshot({
                  revState: snapshotRevState,
                  content: effectiveContent,
                });
                setRuntimeError(null);
                resetSessionDraft(ownerKey);
                setResetConfirmOpen(false);
                setCanvasSyncKey((v) => v + 1);
              }}
              data-testid="sandbox-reset-confirm-button"
              className="!h-auto rounded-md border border-warning/50 bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-warning/15"
            >
              {isEnglish ? 'Confirm Reset' : '确认重置'}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => setResetConfirmOpen(false)}
              data-testid="sandbox-reset-cancel-button"
              className="!h-auto rounded-md border border-border/35 px-2.5 py-1 text-xs font-normal text-muted-foreground transition-colors hover:bg-muted"
            >
              {isEnglish ? 'Cancel' : '取消'}
            </DsButton>
          </div>
        </div>
      )}

      {useInteractiveHtmlCanvas && (
        <div
          data-testid="sandbox-runtime-console"
          role={runtimeError ? 'alert' : undefined}
          className={cn(
            'relative z-20 flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-xs',
            runtimeError
              ? 'border-destructive/35 bg-destructive/10 text-destructive'
              : 'border-border/25 bg-muted/20 text-muted-foreground',
          )}
        >
          <span
            data-testid={runtimeError
              ? 'sandbox-runtime-error-message'
              : runtimeReady ? 'sandbox-runtime-ok-message' : 'sandbox-runtime-loading-message'}
            className="min-w-0 truncate font-mono"
          >
            {runtimeError
              ? `${isEnglish ? 'Runtime error' : '脚本运行错误'}${
                  runtimeError.lineno > 0
                    ? isEnglish
                      ? ` (line ${runtimeError.lineno}${runtimeError.colno > 0 ? `:${runtimeError.colno}` : ''})`
                      : `（第 ${runtimeError.lineno} 行${runtimeError.colno > 0 ? `:${runtimeError.colno}` : ''}）`
                    : ''
                }: ${runtimeError.message}`
              : !runtimeReady
                ? (isEnglish ? 'Loading preview…' : '正在加载预览…')
                : isEnglish
                  ? `Sandbox runtime · v${activeVersion} · Ready`
                  : `运行控制台 · v${activeVersion} · 运行正常`}
          </span>
          {runtimeError && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => setRuntimeError(null)}
              data-testid="sandbox-runtime-clear-error"
              className="!h-auto shrink-0 rounded px-1.5 py-0.5 text-xs font-medium hover:bg-destructive/15"
            >
              {isEnglish ? 'Clear' : '清除'}
            </DsButton>
          )}
        </div>
      )}

      <CustomScrollArea
        className="min-h-0 flex-1"
        viewportRef={scrollViewportRef}
        viewportClassName={documentCanvas ? 'bg-background' : 'bg-[radial-gradient(circle_at_top,_hsl(var(--card)/0.55),_transparent_58%)] p-4'}
        orientation="both"
      >
        <div
          ref={canvasRef}
          data-testid="sandbox-runtime-canvas"
          className={cn(
            !documentCanvas && 'rounded-2xl border border-border/35 shadow-[var(--shadow-shell-soft)]',
            'relative z-10 mx-auto w-full min-w-0 min-h-[360px] bg-background md:min-h-[520px] [&_[data-expanded="true"]]:!relative [&_[data-expanded="true"]]:!inset-auto [&_[data-expanded="true"]]:!z-10 [&_[data-expanded="true"]]:!h-auto [&_[data-expanded="true"]]:!min-h-[480px] [&_[data-expanded="true"]]:!w-full',
            useInteractiveHtmlCanvas ? 'overflow-visible' : 'overflow-hidden',
            !useInteractiveHtmlCanvas &&
              effectiveKind !== 'openui' &&
              effectiveKind !== 'generative-ui' &&
              'h-full',
            viewportClasses[viewportPreset],
          )}
        >
          {useInteractiveHtmlCanvas ? (
            <InteractiveHtmlCanvas
              key={`${activeSession.id}:${canvasSyncKey}`}
              html={effectiveContent}
              widgetId={effectiveWidgetId || undefined}
              workTitle={effectiveTitle}
              title={effectiveTitle}
              expanded
              externalVersion={activeVersion}
              remeasureKey={`${viewportPreset}:${dockedInspector ? '1' : '0'}:${activeVersion}:${layoutRemeasureTick}`}
              onRequestPatch={handleRequestPatch}
              onHtmlChange={(nextHtml) => {
                setRuntimeError(null);
                setResetConfirmOpen(false);
                setPreResetSnapshot(null);
                const cleanHtml = stripSandboxRunRuntimeGuard(nextHtml);
                if (pinnedRecord) {
                  applyPatchToArtifact(pinnedRecord.artifactId, { content: cleanHtml });
                } else {
                  commitSessionRevision(cleanHtml, effectiveOwnerKey);
                }
                if (cleanHtml !== nextHtml) {
                  setCanvasSyncKey((v) => v + 1);
                }
              }}
            />
          ) : effectiveKind === 'openui' || effectiveKind === 'generative-ui' ? (
            customRenderer ? (
              <div className={documentCanvas ? "p-4 sm:p-5" : "p-4"} data-testid={`sandbox-custom-artifact-${effectiveKind}`}>
                {React.createElement(customRenderer, {
                  content: effectiveContent,
                  widgetId: effectiveWidgetId || undefined,
                  title: effectiveTitle,
                })}
              </div>
            ) : (
              <div className="p-4 text-xs text-muted-foreground" data-testid="sandbox-renderer-fallback">
                <p className="mb-2">{t('sandbox.rendererUnavailable')}</p>
                <pre className="overflow-auto whitespace-pre-wrap break-all font-mono text-foreground">
                  {effectiveContent}
                </pre>
              </div>
            )
          ) : (
            <HtmlSandboxPreview
              mode="chat-safe"
              htmlContent={effectiveContent}
              height="100%"
              title={effectiveTitle}
              className="h-full w-full"
            />
          )}
        </div>
      </CustomScrollArea>
    </div>
  );


  return (
    <section
      ref={rootRef}
      className={cn(
        'flex h-full min-h-0 flex-col bg-[color:var(--shell-workspace-panel)]',
        className,
      )}
    >
      {inChat && (toolbarHost ? createPortal(artifactBar, toolbarHost) : toolbarHost === undefined && artifactBar)}
      {!hideToolbar && !inChat && (
        <div className="relative z-20 shrink-0">
          <SandboxToolbar
            title={effectiveTitle}
            subtitle={subtitle}
            inspectorOpen={inspectorOpen}
            onToggleInspector={handleToggleInspector}
            onClose={handleClose}
            hideInspectorToggle={hideInspectorToggle}
          />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        {inChat ? previewShell : isSmallScreen ? (
          <div className="flex h-full min-h-0 flex-col">
            <div className="min-h-0 flex-1">{previewShell}</div>
            {inspectorOpen ? inspectorShell : null}
          </div>
        ) : (
          <PanelGroup
            direction="horizontal"
            className="h-full"
            onLayout={() => {
              resetPreviewScroll();
              setLayoutRemeasureTick((v) => v + 1);
            }}
          >
            <Panel
              id="sandbox-preview-panel"
              order={1}
              defaultSize={inspectorOpen ? 74 : 100}
              minSize={58}
              className="h-full min-w-0"
            >
              {previewShell}
            </Panel>

            {inspectorOpen ? (
              <>
                <PanelResizeHandle
                  hitAreaMargins={{ coarse: 19, fine: 5 }}
                  className="w-px bg-border/35 transition-colors hover:bg-primary/30 active:bg-primary/50"
                />
                <Panel
                  id="sandbox-inspector-panel"
                  order={2}
                  defaultSize={26}
                  minSize={20}
                  maxSize={36}
                  className="min-w-0"
                >
                  {inspectorShell}
                </Panel>
              </>
            ) : null}
          </PanelGroup>
        )}
      </div>
    </section>
  );
}

export default SandboxWorkbenchSurface;

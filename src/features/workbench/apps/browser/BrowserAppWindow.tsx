/**
 * 内置浏览器 chrome 窗（BROWSER · B2b）
 *
 * Slim top-level orchestrator composing:
 * - `useNativeBrowserSurface` / `domSurfaceOcclusion` (native WebView geometry, occlusion & idle standin cache)
 * - `useBrowserWindowControls` & `useLocalOriginAccessGrant` (gates, navigation, tabs, share-tab, handback, local origin grant)
 * - `useBrowserStudyController` & `useBrowserRegionPicker` (VFS save/download, context menu, video companion, region picker)
 * - `RemoteScreencastViewport` / `useRemoteScreencastBridge` (remote CDP screencast canvas & bridge)
 * - `BrowserTabStrip`, slot-composed `BrowserToolbar`, `BrowserStatusBanners`, `BrowserPageStateOverlay`
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useBrowserSession, useBrowserSessionStore } from '@/features/browser';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useAppsPanelOpen } from '../../components/appsPanelStore';
import { useWorkbenchOverlay } from '../../core/shortcuts';
import type { AppWindowProps } from '../../core/types';
import { useWindowStore, useWindowTransientPhase } from '../../core/windowStore';
import { useWbSysSize } from '../system/useWbSysSize';
import {
  BROWSER_FOCUS_ADDRESS_EVENT,
  type BrowserFocusAddressEventDetail,
} from './browserChromeEvents';
import { BrowserRegionPickerOverlay } from './BrowserRegionPickerOverlay';
import { sourcePage } from './browserSource';
import {
  BrowserPriorityBanner,
  BrowserSourceHintBanner,
  BrowserVideoCompanionBar,
  resolvePriorityBanner,
} from './BrowserStatusBanners';
import { ensureBrowserFallbackAnchorHandler } from './browserStudyActions';
import { BrowserPageStateOverlay } from './BrowserSurfacePlaceholders';
import { BrowserTabStrip } from './BrowserTabStrip';
import {
  BrowserAddressBar,
  BrowserControlStatus,
  BrowserMoreMenu,
  BrowserNavControls,
  BrowserShareTabButton,
  BrowserStudyActionButtons,
  BrowserToolbar,
  BrowserToolbarActions,
  browserConnectionSecurity,
} from './BrowserToolbar';
import { LocalhostOriginGrantDialog } from './LocalhostOriginGrantDialog';
import { RemoteExcerptMenu } from './RemoteExcerptMenu';
import { RemoteScreencastViewport } from './RemoteScreencastViewport';
import {
  INITIAL_REGION_PICKER_STATE,
  useBrowserRegionPicker,
  type RegionPickerState,
} from './useBrowserRegionPicker';
import {
  BROWSER_LEARNING_ASK_AI_EVENT,
  useBrowserStudyController,
} from './useBrowserStudyController';
import {
  useBrowserLaunchabilityGate,
  useBrowserWindowControls,
} from './useBrowserWindowControls';
import { useLocalOriginAccessGrant } from './useLocalOriginAccessGrant';
import { useNativeBrowserSurface } from './useNativeBrowserSurface';
import { useRemoteScreencastBridge } from './useRemoteScreencastBridge';
import './BrowserAppWindow.css';

ensureBrowserFallbackAnchorHandler();

export { BROWSER_LEARNING_ASK_AI_EVENT };

const BrowserAppWindow: React.FC<AppWindowProps> = ({
  windowId,
  launchPayload,
  onTitleChange,
  isActive,
  isVisible,
}) => {
  const { t } = useTranslation('workbench');
  // 窗口内容区尺寸分级（data-wb-sys-size），供 CSS 收紧窄窗 chrome 留白
  const { ref: sizeRef } = useWbSysSize();
  const session = useBrowserSession({ launchPayload, hydrateOnMount: true });
  const documentRevision = useBrowserSessionStore((s) => s.documentRevision);
  const cachedSurfaceSnapshotUrl = useBrowserSessionStore((s) => s.cachedSurfaceSnapshotUrl);
  const pendingDownloadNotice = useBrowserSessionStore((s) => s.pendingDownloadNotice);
  const dismissDownloadNotice = useBrowserSessionStore((s) => s.dismissDownloadNotice);
  const closeSession = session.closeSession;

  const { gatesDisabled, refreshLaunchability } = useBrowserLaunchabilityGate(
    session.hydrateFromRust,
  );

  const localOriginGrant = useLocalOriginAccessGrant({
    navigate: session.navigate,
    reload: session.reload,
    clearError: session.clearError,
  });

  const [titlebarTarget, setTitlebarTarget] = useState<HTMLElement | null>(null);
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const [isWideToolbar, setIsWideToolbar] = useState(true);
  const [regionPickerState, setRegionPickerState] = useState<RegionPickerState>(
    INITIAL_REGION_PICKER_STATE,
  );

  const addressRef = useRef<HTMLInputElement | null>(null);
  const pageSlotRef = useRef<HTMLDivElement | null>(null);
  const pageGenerationRef = useRef(0);
  const activeWindowRef = useRef(isActive && isVisible);
  activeWindowRef.current = isActive && isVisible;

  useLayoutEffect(() => {
    return () => {
      pageGenerationRef.current += 1;
    };
  }, [session.sessionId, session.activeTabId, session.currentUrl]);

  useLayoutEffect(() => {
    const escapedWindowId =
      typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(windowId) : windowId;
    const shell = document.querySelector<HTMLElement>(`[data-wb-window-id="${escapedWindowId}"]`);
    const queryRoot: ParentNode = shell ?? document;
    let observer: MutationObserver | null = null;
    const findTarget = (): HTMLElement | null => {
      const target =
        Array.from(queryRoot.querySelectorAll<HTMLElement>('[data-wb-titlebar-slot]')).find(
          (element) => element.dataset.windowId === windowId,
        ) ?? null;
      setTitlebarTarget((current) => (current === target ? current : target));
      if (target) observer?.disconnect();
      return target;
    };
    if (!findTarget()) {
      observer = new MutationObserver(findTarget);
      observer.observe(shell ?? document.body, { childList: true, subtree: true });
    }
    return () => observer?.disconnect();
  }, [windowId]);

  const setCombinedRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (typeof sizeRef === 'function') {
        (sizeRef as (el: HTMLDivElement | null) => void)(node);
      } else if (sizeRef && 'current' in sizeRef) {
        (sizeRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
      setRootEl(node);
    },
    [sizeRef],
  );

  useEffect(() => {
    if (!rootEl || typeof ResizeObserver !== 'function') return;
    const syncWidth = () => {
      const width = rootEl.getBoundingClientRect().width;
      // 在无真实布局测量的测试环境中（width === 0）维持宽栏默认态，真实视口严格以 760px 分界。
      if (width > 0) setIsWideToolbar(width >= 760);
    };
    const observer = new ResizeObserver(syncWidth);
    observer.observe(rootEl);
    syncWidth();
    return () => observer.disconnect();
  }, [rootEl]);

  const workbenchOverlayOpen = useWorkbenchOverlay(
    (state) => state.exposeOpen || state.cheatsheetOpen,
  );
  const appsPanelOpen = useAppsPanelOpen();
  const transientPhase = useWindowTransientPhase(windowId);

  const browserOverlayOpen =
    workbenchOverlayOpen ||
    appsPanelOpen ||
    transientPhase != null ||
    regionPickerState.open ||
    localOriginGrant.pendingLocalOriginPrompt !== null;

  const { hostMode, domOccluded, recordHostMode, refreshHostMode } = useNativeBrowserSurface({
    windowId,
    slotRef: pageSlotRef,
    sessionId: session.sessionId,
    activeTabId: session.activeTabId,
    currentUrl: session.currentUrl,
    loading: session.loading,
    gatesDisabled,
    isVisible: isVisible && session.contentVisible,
    overlayOpen: browserOverlayOpen,
  });

  const controls = useBrowserWindowControls({
    session,
    hostMode,
    recordHostMode,
    refreshHostMode,
    isActive,
    isVisible,
    addressRef,
    titlebarTarget,
    rootEl,
    gatesDisabled,
    refreshLaunchability,
  });

  const study = useBrowserStudyController({
    windowId,
    sessionId: session.sessionId,
    activeTabId: session.activeTabId,
    currentUrl: session.currentUrl,
    title: session.title,
    loading: session.loading,
    navigate: session.navigate,
    gatesDisabled,
    isVisible,
    activeWindowRef,
    pageGenerationRef,
  });

  const regionPicker = useBrowserRegionPicker({
    sessionId: session.sessionId,
    activeTabId: session.activeTabId,
    currentUrl: session.currentUrl,
    title: session.title,
    screencastFrame: session.screencastFrame,
    hostMode,
    gatesDisabled,
    isActive,
    pageGenerationRef,
    regionPickerState,
    setRegionPickerState,
  });

  const remote = useRemoteScreencastBridge({
    sessionId: session.sessionId,
    activeTabId: session.activeTabId,
    currentUrl: session.currentUrl,
    sendRemoteInput: session.sendRemoteInput,
    reconnectRemote: session.reconnectRemote,
    hostMode,
    documentRevision,
    pageGenerationRef,
  });

  useEffect(() => {
    return () => {
      queueMicrotask(() => {
        const windows = useWindowStore.getState().windows;
        if (windows[windowId] || Object.values(windows).some((entry) => entry.typeId === 'browser')) {
          return;
        }
        void closeSession().catch((error) => {
          console.warn('[BrowserSurface] close cleanup failed:', error);
        });
      });
    };
  }, [closeSession, windowId]);

  useEffect(() => {
    const pageTitle = session.title?.trim();
    onTitleChange(pageTitle || t('workbench:apps.browser'));
  }, [onTitleChange, t, session.title]);

  useEventRegistry(
    [
      {
        target: 'window',
        type: BROWSER_FOCUS_ADDRESS_EVENT,
        listener: (event) => {
          const detail = (event as CustomEvent<BrowserFocusAddressEventDetail>).detail;
          if (!detail || detail.windowId !== windowId) return;
          if (!isActive || !isVisible) {
            detail.acknowledge(false);
            return;
          }
          addressRef.current?.focus();
          addressRef.current?.select();
          detail.acknowledge(document.activeElement === addressRef.current);
        },
      },
    ],
    [isActive, isVisible, windowId],
  );

  useEffect(() => {
    if (!launchPayload || typeof launchPayload !== 'object') return undefined;
    if ((launchPayload as { focusAddress?: unknown }).focusAddress !== true) return undefined;
    const emit = () => {
      if (!activeWindowRef.current) return;
      addressRef.current?.focus();
      addressRef.current?.select();
    };
    emit();
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(emit);
      return () => cancelAnimationFrame(rafId);
    }
    return undefined;
  }, [launchPayload]);

  const hasSession = Boolean(session.sessionId);
  const visibleTabs = !gatesDisabled && session.sessionId ? session.tabs : [];
  const sharedTabId = session.sharedTab?.kind === 'user_tab' ? session.sharedTab.tabId : null;
  const priorityBanner = gatesDisabled
    ? null
    : resolvePriorityBanner({
        hostMode,
        sessionId: session.sessionId,
        lastError: session.lastError,
        remoteDisconnected: session.remoteDisconnected,
        remoteDisconnectReason: session.remoteDisconnectReason,
        pendingHandoff: session.pendingHandoff,
        takeoverReason: session.takeoverReason,
        handbackBusy: session.handbackBusy,
        endedHandoffNotice: session.endedHandoffNotice,
        pendingDownloadNotice,
        reconnectingRemote: remote.reconnectingRemote,
        importingDownload: study.importingDownload,
      });

  return (
    <>
      {titlebarTarget
        ? createPortal(
            <BrowserTabStrip
              tabs={visibleTabs}
              activeTabId={session.activeTabId}
              sharedTabId={sharedTabId}
              inTitlebar
              onSelectTab={controls.handleSelectTab}
              onCloseTab={controls.handleCloseTab}
              onNewTab={controls.handleNewTab}
            />,
            titlebarTarget,
          )
        : null}
      <div
        ref={setCombinedRootRef}
        className="wb-browser-root"
        data-wb-browser-app
        data-wb-browser-chrome
        data-active={isActive ? 'true' : 'false'}
        data-loading={session.loading ? 'true' : 'false'}
        data-toolbar-layout={isWideToolbar ? 'wide' : 'compact'}
      >
        {!titlebarTarget ? (
          <BrowserTabStrip
            tabs={visibleTabs}
            activeTabId={session.activeTabId}
            sharedTabId={sharedTabId}
            onSelectTab={controls.handleSelectTab}
            onCloseTab={controls.handleCloseTab}
            onNewTab={controls.handleNewTab}
          />
        ) : null}
        <BrowserToolbar>
          <BrowserNavControls
            canGoBack={!gatesDisabled && session.canGoBack}
            canGoForward={!gatesDisabled && session.canGoForward}
            canReload={isWideToolbar && !gatesDisabled && hasSession}
            loading={session.loading}
            onBack={controls.handleBack}
            onForward={controls.handleForward}
            onReload={controls.handleReload}
            onStop={controls.handleStop}
          />
          <BrowserAddressBar
            draft={session.addressDraft}
            loading={session.loading}
            disabled={gatesDisabled}
            security={browserConnectionSecurity(session.currentUrl, hasSession)}
            inputRef={addressRef}
            onDraftChange={session.setAddressDraft}
            onSubmit={controls.handleNavigate}
          />
          <BrowserToolbarActions>
            {!gatesDisabled ? (
              <>
                {hostMode === 'remote' &&
                  session.sessionId &&
                  session.controlMode === 'user' &&
                  !session.loading &&
                  Boolean(sourcePage(session.currentUrl)) && (
                    <RemoteExcerptMenu
                      key={`${session.sessionId}:${session.activeTabId}:${session.currentUrl}:${documentRevision}`}
                      sessionId={session.sessionId}
                      pageUrl={session.currentUrl}
                    />
                  )}
                <BrowserShareTabButton
                  hasSession={hasSession}
                  sharedTab={session.sharedTab}
                  sharingBusy={controls.sharingBusy}
                  isWideToolbar={isWideToolbar}
                  onToggleShareTab={controls.handleToggleShareTab}
                />
                <BrowserStudyActionButtons
                  hasSession={hasSession}
                  loading={session.loading}
                  savingPage={study.savingPage}
                  capturingRegion={regionPicker.capturingRegion}
                  isWideToolbar={isWideToolbar}
                  onSavePage={study.handleSavePage}
                  onStartRegionPicker={regionPicker.handleStartRegionPicker}
                />
                <BrowserMoreMenu
                  hasSession={hasSession}
                  loading={session.loading}
                  isWideToolbar={isWideToolbar}
                  hasVisibleTabs={visibleTabs.length > 0}
                  capturingRegion={regionPicker.capturingRegion}
                  extracting={study.extracting}
                  onReload={controls.handleReload}
                  onStartRegionPicker={regionPicker.handleStartRegionPicker}
                  onExtractContent={study.handleExtractContent}
                  onNewTab={controls.handleNewTab}
                />
              </>
            ) : null}
            <BrowserControlStatus
              controlMode={session.controlMode}
              onTakeOver={controls.handleTakeOver}
            />
          </BrowserToolbarActions>
        </BrowserToolbar>
        {!gatesDisabled ? (
          <>
            <BrowserSourceHintBanner currentUrl={session.currentUrl} />
            <BrowserVideoCompanionBar
              sessionId={session.sessionId}
              capturing={study.capturingVideoMoment}
              onCaptureMoment={study.handleCaptureVideoMoment}
              onSetPlaybackRate={study.handleSetVideoPlaybackRate}
            />
            <BrowserPriorityBanner
              banner={priorityBanner}
              onClearError={session.clearError}
              onReconnectRemote={remote.handleReconnectRemote}
              onResumeAgentControl={controls.handleResumeAgentControl}
              onCancelHandback={controls.handleCancelHandback}
              onDismissEndedHandoff={session.dismissEndedHandoffNotice}
              onImportDownload={study.handleImportDownload}
              onDismissDownload={dismissDownloadNotice}
            />
          </>
        ) : null}
        <div
          className="wb-browser-page-frame"
          data-wb-browser-page-frame
          data-host-mode={hostMode ?? 'pending'}
          aria-busy={session.loading || undefined}
        >
          <div ref={pageSlotRef} className="wb-browser-page-slot" data-wb-browser-page-slot>
            {session.sessionId &&
            hostMode === 'embedded' &&
            (browserOverlayOpen || domOccluded) &&
            !regionPickerState.open &&
            cachedSurfaceSnapshotUrl ? (
              <img
                src={cachedSurfaceSnapshotUrl}
                alt=""
                aria-hidden="true"
                className="wb-browser-occlusion-standin"
                data-testid="wb-browser-occlusion-standin"
              />
            ) : null}
            {session.sessionId && hostMode === 'remote' ? (
              <RemoteScreencastViewport
                frame={session.screencastFrame}
                controlMode={session.controlMode}
                onRemoteInput={remote.handleRemoteInput}
                onFrameAck={remote.handleRemoteFrameAck}
                onViewportResize={remote.handleRemoteViewportResize}
                onAutoTakeOver={controls.handleTakeOver}
              />
            ) : null}
          </div>
          <BrowserRegionPickerOverlay
            open={regionPickerState.open}
            imageDataUrl={regionPickerState.imageDataUrl}
            viewportWidth={regionPickerState.width}
            viewportHeight={regionPickerState.height}
            pageUrl={session.currentUrl}
            pageTitle={session.title}
            onCancel={regionPicker.handleCancelRegionPicker}
            onConfirm={regionPicker.handleConfirmRegionPicker}
            onSaveToNote={regionPicker.handleRegionSaveToNote}
            onCreateFlashcard={regionPicker.handleRegionCreateFlashcard}
            onResolveRegionCapture={regionPicker.handleResolveRegionCapture}
          />
          <BrowserPageStateOverlay
            sessionId={session.sessionId}
            hostMode={hostMode}
            gatesDisabled={gatesDisabled}
            activatingBrowser={controls.activatingBrowser}
            onActivateBrowser={controls.handleActivateBrowser}
            onShowContent={controls.handleShowContent}
            onPromoteToInteractive={controls.handlePromoteToInteractive}
          />
        </div>
      </div>
      <LocalhostOriginGrantDialog
        open={!gatesDisabled && localOriginGrant.pendingLocalOriginPrompt !== null}
        origin={localOriginGrant.pendingLocalOriginPrompt?.origin ?? ''}
        url={localOriginGrant.pendingLocalOriginPrompt?.url ?? ''}
        reason={localOriginGrant.pendingLocalOriginPrompt?.reason ?? null}
        submitting={localOriginGrant.grantingLocalAccess}
        onGrant={localOriginGrant.handleGrantLocalOrigin}
        onCancel={localOriginGrant.dismissLocalOriginPrompt}
      />
    </>
  );
};

export default BrowserAppWindow;

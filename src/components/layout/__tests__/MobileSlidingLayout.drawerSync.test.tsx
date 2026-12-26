import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MobileHeaderProvider, MobileHeaderActiveViewSync, useMobileHeader } from '@/components/layout/MobileHeaderContext';
import { MobileLayoutProvider, useMobileLayout } from '@/components/layout/MobileLayoutContext';
import { MobileSlidingLayout } from '@/components/layout/MobileSlidingLayout';
import { ViewLayerRenderer } from '@/app/components/ViewLayerRenderer';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { GlobalPomodoroWidget } from '@/features/pomodoro/components/GlobalPomodoroWidget';
import { usePomodoroStore } from '@/features/pomodoro/stores/usePomodoroStore';
import { DEFAULT_POMODORO_SETTINGS } from '@/features/pomodoro/types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock('@/utils/platform', () => ({
  isWebUiShell: () => false,
  isAndroidMobileShell: () => false,
  isMacOS: () => false,
  isMobilePlatform: () => true,
}));

vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: () => false,
}));

vi.mock('@/hooks/useKeyboardHeight', () => ({
  useKeyboardInset: () => 0,
  useIsKeyboardShown: () => false,
}));

vi.mock('@/hooks/useComposerDockHeight', () => ({
  useComposerDockHeight: () => null,
}));

vi.mock('@/stores/viewStore', () => ({
  useViewStore: (selector: (s: { currentView: string }) => unknown) => selector({ currentView: 'chat-v2' }),
}));

vi.mock('@/features/workbench/core/windowStore', () => ({
  useWindowStore: (selector: (s: { windows: Record<string, unknown> }) => unknown) => selector({ windows: {} }),
}));

vi.mock('@/features/pomodoro/miniWindow', () => ({
  openPomodoroMiniWindow: vi.fn(async () => true),
  closePomodoroMiniWindow: vi.fn(async () => undefined),
  broadcastPomodoroState: vi.fn(),
  isPomodoroMiniWindowOpen: () => false,
  subscribePomodoroMiniWindowOpen: () => () => {},
  EVT_MINI_COMMAND: 'pomodoro:mini-command',
  EVT_MINI_READY: 'pomodoro:mini-ready',
}));

describe('MobileSlidingLayout <-> GlobalPomodoroWidget real drawer sync & a11y', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePomodoroStore.setState({
      mode: 'work',
      status: 'running',
      timeLeft: 1400,
      sessionDuration: 1500,
      phaseExtraSeconds: 0,
      sessionStartTime: new Date().toISOString(),
      currentTaskId: 'task-sync-1',
      currentTaskTitle: '微积分作业',
      settings: { ...DEFAULT_POMODORO_SETTINGS },
      isImmersive: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('only lets the interactive shell layer claim fullscreen and Back without forcing a style flush', async () => {
    const close = vi.fn();
    const visitedViews = { has: () => true };
    const Fullscreen = () => (
      <output data-testid="fullscreen">{String(useMobileLayout().isFullscreenContent)}</output>
    );
    const view = (active: boolean, backdrop = false, extraStyle?: React.CSSProperties) => (
      <MobileLayoutProvider>
        <MobileHeaderProvider>
          <Fullscreen />
          <ViewLayerRenderer
            view="learning-hub"
            currentView={active ? 'learning-hub' : 'settings'}
            visitedViews={visitedViews}
            isBackdrop={backdrop}
            extraStyle={extraStyle}
          >
            <MobileSlidingLayout
              sidebar={<div>资料</div>}
              sidebarOpen
              onSidebarOpenChange={close}
              showSidebarAppNavigation={false}
            >
              <div>笔记</div>
            </MobileSlidingLayout>
          </ViewLayerRenderer>
        </MobileHeaderProvider>
      </MobileLayoutProvider>
    );
    const reads = vi.spyOn(window, 'getComputedStyle');
    try {
      const { container, rerender } = render(view(true));
      const shell = container.querySelector('[data-view-layer-shell]')!;
      const fullscreen = screen.getByTestId('fullscreen');
      await waitFor(() => expect(fullscreen).toHaveTextContent('true'));
      rerender(view(true, false, { visibility: 'hidden' }));
      await waitFor(() => expect(fullscreen).toHaveTextContent('false'));
      expect(handleAndroidBack()).toBe(false);
      rerender(view(true, false, { opacity: 0 }));
      await waitFor(() => expect(fullscreen).toHaveTextContent('true'));
      rerender(view(false, true));
      await waitFor(() => expect(fullscreen).toHaveTextContent('false'));
      expect(handleAndroidBack()).toBe(false);
      rerender(view(true));
      await waitFor(() => expect(fullscreen).toHaveTextContent('true'));
      expect(handleAndroidBack()).toBe(true);
      expect(close).toHaveBeenCalledWith(false);
      expect(reads.mock.calls.some(([element]) => element === shell)).toBe(false);
    } finally {
      reads.mockRestore();
    }
  });

  describe('text selection and edge navigation', () => {
    beforeEach(() => {
      // Some jsdom workers use a different time origin for animation frame timestamps.
      const frame = window.requestAnimationFrame.bind(window);
      const clock = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback =>
        frame(() => callback(performance.now())));
      return () => clock.mockRestore();
    });
    afterEach(() => {
      window.getSelection()?.removeAllRanges();
    });

    function reader(position: 'right' | 'center' = 'right') {
      const navigate = vi.fn();
      const click = vi.fn();
      const content = (
        <div className="ds-pdf-viewer">
          <span>Selectable passage</span>
          <button onClick={click}>Annotate</button>
        </div>
      );
      const { container } = render(
        <MobileHeaderProvider>
          <MobileSlidingLayout sidebar={<div>Sidebar</div>} sidebarWidth={320}
            rightPanelEnabled rightPanel={position === 'right' ? content : <div>Details</div>}
            screenPosition={position} onScreenPositionChange={navigate} showSidebarAppNavigation={false}>
            {position === 'center' ? content : <div>Library</div>}
          </MobileSlidingLayout>
        </MobileHeaderProvider>,
      );
      const layout = container.firstElementChild as HTMLElement;
      const track = layout.firstElementChild as HTMLElement;
      Object.defineProperty(layout, 'clientWidth', { configurable: true, value: 390 });
      layout.getBoundingClientRect = () => new DOMRect(0, 0, 390, 844);
      fireEvent.resize(window);
      const passage = screen.getByText('Selectable passage');
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      const select = () => {
        selection.selectAllChildren(passage);
        fireEvent(document, new Event('selectionchange'));
      };
      const point = (clientX: number, clientY = 140) => ({ clientX, clientY });
      const start = (x: number) => fireEvent.touchStart(passage, { touches: [point(x)] });
      const move = (x: number, y?: number) => fireEvent.touchMove(passage, { touches: [point(x, y)] });
      const end = () => fireEvent.touchEnd(passage, { touches: [] });
      return { navigate, click, track, layout, passage, selection, select, point, start, move, end };
    }

    it.each([
      ['right', 9, 220, 'before'], ['right', 20, 229, 'before'], ['right', 21, 230, 'before'],
      ['right', 9, 220, 'long press'], ['right', 9, 220, 'during drag'], ['right', 9, 220, 'at release'],
      ['center', 381, 170, 'before'], ['center', 370, 161, 'during drag'],
    ] as const)('leaves %s text selected from x=%i to %i (%s)', async (position, from, to, when) => {
      const { navigate, track, layout, selection, select, start, move, end } = reader(position);
      const origin = track.style.transform;
      if (when === 'before') select();
      start(from);
      if (when === 'during drag' || when === 'at release') {
        expect(move((from + to) / 2)).toBe(false);
        expect(track.style.transform).not.toBe(origin);
      }
      if (when !== 'before') select();
      if (when !== 'at release') expect(move(to)).toBe(true);
      end();
      expect(navigate).not.toHaveBeenCalled();
      expect(selection.toString()).toBe('Selectable passage');
      expect(layout).not.toHaveClass('select-none');
      await waitFor(() => expect(track.style.transform).toBe(origin), { timeout: 3000 });
      selection.removeAllRanges();
      start(9);
      move(220);
      end();
      expect(navigate.mock.calls).toEqual([[position === 'right' ? 'center' : 'left']]);
    });

    it('yields at release even before the queued selectionchange notification', () => {
      const { navigate, passage, selection, start, move, end } = reader();
      start(20);
      expect(move(229)).toBe(false);
      selection.selectAllChildren(passage);
      end();
      expect(navigate).not.toHaveBeenCalled();
      expect(selection.toString()).toBe('Selectable passage');
    });

    it('keeps the canceled drag closed when the selection collapses before release', async () => {
      const { navigate, track, selection, select, start, move, end } = reader();
      const origin = track.style.transform;
      start(9);
      expect(move(220)).toBe(false);
      select();
      selection.removeAllRanges();
      fireEvent(document, new Event('selectionchange'));
      expect(move(226)).toBe(true);
      await waitFor(() => expect(track.style.transform).toBe(origin), { timeout: 3000 });
      end();
      expect(navigate).not.toHaveBeenCalled();
      start(9);
      move(220);
      end();
      expect(navigate.mock.calls).toEqual([['center']]);
    });

    it('protects mouse selection in this layout while allowing a return with outside text selected', () => {
      const { navigate, passage, selection, point, select } = reader();
      fireEvent.mouseDown(passage, point(9));
      select();
      expect(fireEvent.mouseMove(document, point(220))).toBe(true);
      fireEvent.mouseUp(document);
      expect(navigate).not.toHaveBeenCalled();

      render(<div>Outside the layout</div>);
      selection.selectAllChildren(screen.getByText('Outside the layout'));
      fireEvent.mouseDown(passage, point(9));
      expect(fireEvent.mouseMove(document, point(220))).toBe(false);
      fireEvent.mouseUp(document);
      expect(navigate.mock.calls).toEqual([['center']]);
    });

    it.each([9, 20, 21])('keeps the unselected reader edge at 20px (x=%i)', from => {
      const { navigate, start, move, end } = reader();
      start(from);
      expect(move(from + 215)).toBe(from > 20);
      end();
      expect(navigate.mock.calls).toEqual(from > 20 ? [] : [['center']]);
    });

    it('preserves taps, vertical scrolling, pinch cancellation and the next return', () => {
      const { navigate, click, passage, point, start, move, end } = reader();
      start(9);
      expect(move(15, 350)).toBe(true);
      end();
      start(9);
      fireEvent.touchStart(passage, { touches: [point(9), point(160)] });
      expect(move(220)).toBe(true);
      end();
      start(9);
      move(220);
      fireEvent.touchCancel(passage);
      expect(navigate).not.toHaveBeenCalled();
      const button = screen.getByText('Annotate');
      fireEvent.touchStart(button, { touches: [point(9)] });
      fireEvent.touchEnd(button, { touches: [] });
      fireEvent.click(button);
      expect(click).toHaveBeenCalledOnce();
      start(9);
      move(220);
      end();
      expect(navigate.mock.calls).toEqual([['center']]);
    });
  });

  it('abandons the old drag position when the viewport changes before release', () => {
    const change = vi.fn();
    const { container } = render(
      <MobileHeaderProvider>
        <MobileSlidingLayout sidebar={<div>Sidebar</div>} sidebarOpen={false} onSidebarOpenChange={change}>
          <div>Main</div>
        </MobileSlidingLayout>
      </MobileHeaderProvider>,
    );
    const layout = container.firstElementChild as HTMLElement;
    const track = layout.firstElementChild as HTMLElement;
    const resize = (width: number) => {
      Object.defineProperty(layout, 'clientWidth', { configurable: true, value: width });
      fireEvent(window, new Event('resize'));
    };
    resize(375);
    fireEvent.touchStart(layout, { touches: [{ clientX: 5, clientY: 30 }] });
    fireEvent.touchMove(layout, { touches: [{ clientX: 104, clientY: 30 }] });
    expect(track.style.transform).toContain('-216px');
    resize(320);
    expect(track.style.transform).toContain('-280px');
    fireEvent.touchEnd(layout, { touches: [] });
    expect(change).not.toHaveBeenCalled();
    fireEvent.touchStart(layout, { touches: [{ clientX: 5, clientY: 30 }] });
    fireEvent.touchMove(layout, { touches: [{ clientX: 104, clientY: 30 }] });
    fireEvent.touchEnd(layout, { touches: [] });
    expect(change).toHaveBeenCalledWith(true);
  });

  it('synchronizes MobileSlidingLayout drawerOpen state into MobileHeaderContext so GlobalPomodoroWidget yields automatically', async () => {
    const { rerender } = render(
      <MobileHeaderProvider>
        <MobileSlidingLayout
          sidebar={<div>Sidebar Nav</div>}
          sidebarOpen={false}
          onSidebarOpenChange={vi.fn()}
          showSidebarAppNavigation={false}
        >
          <div>Main Content</div>
        </MobileSlidingLayout>
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    expect(screen.getByTestId('global-pomodoro-pill')).toBeInTheDocument();

    rerender(
      <MobileHeaderProvider>
        <MobileSlidingLayout
          sidebar={<div>Sidebar Nav</div>}
          sidebarOpen={true}
          onSidebarOpenChange={vi.fn()}
          showSidebarAppNavigation={false}
        >
          <div>Main Content</div>
        </MobileSlidingLayout>
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('global-pomodoro-pill')).toBeNull();
    });

    rerender(
      <MobileHeaderProvider>
        <MobileSlidingLayout
          sidebar={<div>Sidebar Nav</div>}
          sidebarOpen={false}
          onSidebarOpenChange={vi.fn()}
          showSidebarAppNavigation={false}
        >
          <div>Main Content</div>
        </MobileSlidingLayout>
        <GlobalPomodoroWidget />
      </MobileHeaderProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('global-pomodoro-pill')).toBeInTheDocument();
    });
  });

  it('exposes a descriptive accessible aria-label on the Abandon? confirm button', () => {
    render(<GlobalPomodoroWidget />);
    const pill = screen.getByTestId('global-pomodoro-pill');

    fireEvent.mouseEnter(pill);
    fireEvent.click(screen.getByTestId('pomodoro-pill-stop-btn'));

    const confirmBtn = screen.getByTestId('pomodoro-pill-stop-confirm-btn');
    const ariaLabel = confirmBtn.getAttribute('aria-label') ?? '';
    expect(ariaLabel.trim().length).toBeGreaterThan(0);
  });

  it('keeps MobileInFlowHeader synchronously visible when returning from right panel to center screen', () => {
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 360 });
    window.dispatchEvent(new Event('resize'));
    const onScreenPositionChange = vi.fn();

    function LearningHubHeaderProbe({ hideForRightDetail }: { hideForRightDetail: boolean }) {
      useMobileHeader(
        'learning-hub',
        { title: '408 操作系统', showBackButton: true, onBack: vi.fn(), hidden: hideForRightDetail },
        [hideForRightDetail],
      );
      return <div data-testid="center-folder">Folder List</div>;
    }

    try {
      const { container, rerender } = render(
        <MobileLayoutProvider>
          <MobileHeaderProvider>
            <MobileHeaderActiveViewSync activeView="learning-hub" />
            <MobileSlidingLayout
              sidebar={<div>Sidebar</div>}
              rightPanel={<div>Note Detail</div>}
              screenPosition="right"
              onScreenPositionChange={onScreenPositionChange}
              showSidebarAppNavigation={false}
            >
              <LearningHubHeaderProbe hideForRightDetail={true} />
            </MobileSlidingLayout>
          </MobileHeaderProvider>
        </MobileLayoutProvider>,
      );

      rerender(
        <MobileLayoutProvider>
          <MobileHeaderProvider>
            <MobileHeaderActiveViewSync activeView="learning-hub" />
            <MobileSlidingLayout
              sidebar={<div>Sidebar</div>}
              rightPanel={<div>Note Detail</div>}
              screenPosition="center"
              onScreenPositionChange={onScreenPositionChange}
              showSidebarAppNavigation={false}
            >
              <LearningHubHeaderProbe hideForRightDetail={false} />
            </MobileSlidingLayout>
          </MobileHeaderProvider>
        </MobileLayoutProvider>,
      );

      const header = container.querySelector('header');
      expect(header).not.toBeNull();
      expect(header?.className).not.toContain('opacity-0');
      expect(screen.getByText('408 操作系统')).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth });
      window.dispatchEvent(new Event('resize'));
    }
  });
});

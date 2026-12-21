import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useSessionItemRenderer, type SessionDragState } from '../SessionItemRenderer';
import * as media from '@/hooks/useMediaQuery';

vi.mock('@/components/ui/DsButton', () => ({
  DsButton: ({ children, className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button className={className} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@/components/ui/shad/Popover', () => ({
  Popover: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/ui/app-menu/AppMenu', () => {
  const React = require('react');

  const AppMenuContext = React.createContext<{
    open: boolean;
    setOpen: (open: boolean) => void;
  } | null>(null);

  return {
    AppMenu: ({ children, open = false }: { children?: React.ReactNode; open?: boolean }) => {
      const [internalOpen, setInternalOpen] = React.useState(open);
      return (
        <AppMenuContext.Provider value={{ open: internalOpen, setOpen: setInternalOpen }}>
          {children}
        </AppMenuContext.Provider>
      );
    },
    AppMenuTrigger: ({ children }: { children?: React.ReactElement }) => {
      const ctx = React.useContext(AppMenuContext);
      if (!React.isValidElement(children) || !ctx) return <>{children}</>;
      return React.cloneElement(children, {
        onContextMenu: (event: React.MouseEvent) => {
          children.props.onContextMenu?.(event);
          ctx.setOpen(true);
        },
      });
    },
    AppMenuContent: ({ children }: { children?: React.ReactNode }) => {
      const ctx = React.useContext(AppMenuContext);
      if (!ctx?.open) return null;
      return <div data-testid="session-context-menu">{children}</div>;
    },
    AppMenuGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    AppMenuSeparator: () => <div data-testid="session-context-menu-separator" />,
    AppMenuSub: ({ children, openOnClick }: { children?: React.ReactNode; openOnClick?: boolean }) => (
      <div data-testid="session-menu-sub" data-open-on-click={openOnClick ? 'true' : 'false'}>
        {children}
      </div>
    ),
    AppMenuSubTrigger: ({ children, icon }: { children?: React.ReactNode; icon?: React.ReactNode }) => (
      <div>
        {icon}
        <span>{children}</span>
      </div>
    ),
    AppMenuSubContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    AppMenuItem: ({
      children,
      icon,
      onClick,
    }: {
      children?: React.ReactNode;
      icon?: React.ReactNode;
      onClick?: () => void;
    }) => (
      <button type="button" onClick={onClick}>
        {icon}
        <span>{children}</span>
      </button>
    ),
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('react-pdf', () => ({
  Document: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Page: () => <div />,
  Thumbnail: () => <div />,
  pdfjs: {
    GlobalWorkerOptions: {},
  },
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: console,
}));

// Menu interaction does not need live session prefetch or adapter subscriptions.
vi.mock('@/features/chat/core/session/sessionPrefetch', () => ({
  beginSessionHoverPrefetch: vi.fn(),
  cancelSessionHoverPrefetch: vi.fn(),
}));
vi.mock('@/features/chat/hooks/useSessionSidebarIndicators', () => {
  const state = { streamingSessionIds: [], blockingSessionIds: [], unreadSessionIds: [] };
  return {
    useSessionSidebarIndicators: (selector: (value: typeof state) => unknown) => selector(state),
    markSessionSidebarIndicatorSeen: vi.fn(),
  };
});

vi.mock('../components/groups/GroupEditorDialog', () => ({
  PRESET_ICONS: [],
}));

function Harness({
  drag,
  togglePinSession,
  startEditSession,
  archiveSession = vi.fn(),
  pendingArchiveSessionId = null,
  pinned = false,
  hoveredSessionId = 'session-1',
  currentSessionId = null,
  editingSessionId = null,
  pendingDeleteSessionId = null,
  resetDeleteConfirmation = vi.fn(),
  setPendingDeleteSessionId = vi.fn(),
}: {
  drag?: SessionDragState;
  togglePinSession: (sessionId: string, pinned: boolean) => Promise<void>;
  startEditSession: (session: any, e: React.MouseEvent) => void;
  archiveSession?: (sessionId: string) => Promise<void>;
  pendingArchiveSessionId?: string | null;
  pinned?: boolean;
  hoveredSessionId?: string | null;
  currentSessionId?: string | null;
  editingSessionId?: string | null;
  pendingDeleteSessionId?: string | null;
  resetDeleteConfirmation?: () => void;
  setPendingDeleteSessionId?: React.Dispatch<React.SetStateAction<string | null>>;
}) {
  const { renderSessionItem } = useSessionItemRenderer({
    editingSessionId,
    hoveredSessionId,
    currentSessionId,
    pendingDeleteSessionId,
    pendingArchiveSessionId,
    editingTitle: 'Session 1',
    renamingSessionId: null,
    renameError: null,
    groups: [],
    sessions: [
      {
        id: 'session-1',
        title: 'Session 1',
        metadata: pinned ? { pinned: true } : undefined,
      } as any,
    ],
    totalSessionCount: 2,
    t: ((key: string) => key) as any,
    resetDeleteConfirmation,
    setCurrentSessionId: vi.fn(),
    setHoveredSessionId: vi.fn(),
    setEditingTitle: vi.fn(),
    setPendingDeleteSessionId,
    setPendingArchiveSessionId: vi.fn(),
    setSessions: vi.fn(),
    setViewMode: vi.fn(),
    clearDeleteConfirmTimeout: vi.fn(),
    deleteConfirmTimeoutRef: { current: null },
    startEditSession,
    saveSessionTitle: vi.fn(),
    cancelEditSession: vi.fn(),
    moveSessionToGroup: vi.fn(),
    deleteSession: vi.fn(),
    archiveSession,
    togglePinSession,
    formatTime: () => '2h',
  });

  return <div>{renderSessionItem({
    id: 'session-1',
    title: 'Session 1',
    updatedAt: '2026-04-10T00:00:00.000Z',
    metadata: pinned ? { pinned: true } : undefined,
  } as any, drag)}</div>;
}

describe('SessionItemRenderer context menu', () => {
  it('leaves a touch hold for the session menu and keeps mouse drag', () => {
    const touch = vi.spyOn(media, 'useMediaQuery').mockReturnValue(true);
    const onTouchStart = vi.fn();
    const onMouseDown = vi.fn();
    try {
      render(<Harness
        togglePinSession={vi.fn()}
        startEditSession={vi.fn()}
        drag={{
          attributes: {} as SessionDragState['attributes'],
          listeners: { onTouchStart, onMouseDown },
          setNodeRef: vi.fn(),
          isDragging: false,
        }}
      />);
      const row = screen.getByRole('button', { name: /Session 1/ });
      expect(screen.queryByLabelText('page.sessionActions')).toBeNull();
      fireEvent.touchStart(row, { touches: [{ clientX: 110, clientY: 70 }] });
      fireEvent.touchEnd(row);
      expect(onTouchStart).not.toHaveBeenCalled();
      fireEvent.mouseDown(row);
      expect(onMouseDown).toHaveBeenCalledOnce();
      fireEvent.contextMenu(row);
      expect(screen.getByText('page.renameSession')).toBeVisible();
    } finally {
      touch.mockRestore();
    }
  });

  it('does not also reveal swipe actions when a held finger moves after the menu opens', () => {
    const touch = vi.spyOn(media, 'useMediaQuery').mockReturnValue(true);
    try {
      render(<Harness togglePinSession={vi.fn()} startEditSession={vi.fn()} />);
      const row = screen.getByRole('button', { name: /Session 1/ });
      const swipeActions = screen.getByLabelText('page.deleteSession').parentElement!;
      const press = () => fireEvent.touchStart(row, { touches: [{ clientX: 210, clientY: 80 }] });
      const slideLeft = () => {
        fireEvent.touchMove(row, { touches: [{ clientX: 70, clientY: 80 }] });
        fireEvent.touchEnd(row);
      };

      press();
      fireEvent.contextMenu(row);
      slideLeft();
      expect(screen.getByText('page.renameSession')).toBeVisible();
      expect(swipeActions).toHaveAttribute('aria-hidden', 'true');

      press();
      slideLeft();
      expect(swipeActions).toHaveAttribute('aria-hidden', 'false');
    } finally {
      touch.mockRestore();
    }
  });

  it('shows rename, pin, and archive actions on session right click', () => {
    render(<Harness togglePinSession={vi.fn()} startEditSession={vi.fn()} />);

    fireEvent.contextMenu(screen.getByText('Session 1').closest('.group')!);

    expect(screen.getByText('page.renameSession')).toBeInTheDocument();
    expect(screen.getByText('page.pinSession')).toBeInTheDocument();
    expect(screen.getByText('page.archiveSession')).toBeInTheDocument();
  });

  it('wires rename and pin actions from the context menu', () => {
    const startEditSession = vi.fn();
    const togglePinSession = vi.fn().mockResolvedValue(undefined);

    render(<Harness togglePinSession={togglePinSession} startEditSession={startEditSession} />);

    fireEvent.contextMenu(screen.getByText('Session 1').closest('.group')!);
    fireEvent.click(screen.getByText('page.renameSession'));
    fireEvent.click(screen.getByText('page.pinSession'));

    expect(startEditSession).toHaveBeenCalledTimes(1);
    expect(togglePinSession).toHaveBeenCalledWith('session-1', true, undefined);
  });

  it('shows unpin for pinned sessions', () => {
    render(<Harness togglePinSession={vi.fn()} startEditSession={vi.fn()} pinned />);

    fireEvent.contextMenu(screen.getByText('Session 1').closest('.group')!);

    expect(screen.getByText('page.unpinSession')).toBeInTheDocument();
  });

  it('does not show direct left-click pin actions for pinned sessions when idle', () => {
    render(
      <Harness
        togglePinSession={vi.fn()}
        startEditSession={vi.fn()}
        pinned
        hoveredSessionId={null}
      />
    );

    expect(screen.queryByLabelText('page.unpinSession')).not.toBeInTheDocument();
  });

  it('does not show direct left-click pin or archive actions while hovered', () => {
    render(<Harness togglePinSession={vi.fn()} startEditSession={vi.fn()} />);

    expect(screen.queryByLabelText('page.pinSession')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('page.archiveSession')).not.toBeInTheDocument();
  });

  it('archives from the context menu', () => {
    const archiveSession = vi.fn().mockResolvedValue(undefined);
    render(
      <Harness
        togglePinSession={vi.fn()}
        startEditSession={vi.fn()}
        archiveSession={archiveSession}
        pendingArchiveSessionId="session-1"
      />
    );

    fireEvent.contextMenu(screen.getByText('Session 1').closest('.group')!);
    fireEvent.click(screen.getByText('page.archiveSession'));

    expect(archiveSession).toHaveBeenCalledWith('session-1');
  });

  it('enables click-to-open on export submenu for touch devices', () => {
    render(<Harness togglePinSession={vi.fn()} startEditSession={vi.fn()} />);

    fireEvent.contextMenu(screen.getByText('Session 1').closest('.group')!);

    const submenus = screen.getAllByTestId('session-menu-sub');
    expect(submenus.length).toBeGreaterThan(0);
    for (const submenu of submenus) {
      expect(submenu).toHaveAttribute('data-open-on-click', 'true');
    }
  });

  it('renders inline rename input and action buttons outside any role="button" ancestor', () => {
    render(
      <Harness
        togglePinSession={vi.fn()}
        startEditSession={vi.fn()}
        editingSessionId="session-1"
      />,
    );

    const input = screen.getByRole('textbox');
    expect(input).toHaveAccessibleName('page.sessionNamePlaceholder');
    expect(input).toHaveFocus();
    expect(input.closest('[role="button"]')).toBeNull();
    const saveButton = screen.getByRole('button', { name: 'page.saveSessionName' });
    const cancelButton = screen.getByRole('button', { name: 'page.cancelEdit' });
    expect(saveButton.parentElement?.closest('[role="button"]')).toBeNull();
    expect(cancelButton.parentElement?.closest('[role="button"]')).toBeNull();
  });

  it('keeps inline delete confirmation open past 5s and dismisses on Escape', () => {
    vi.useFakeTimers();
    try {
      const resetDeleteConfirmation = vi.fn();
      const setPendingDeleteSessionId = vi.fn();

      render(
        <Harness
          togglePinSession={vi.fn()}
          startEditSession={vi.fn()}
          setPendingDeleteSessionId={setPendingDeleteSessionId}
          resetDeleteConfirmation={resetDeleteConfirmation}
        />,
      );

      fireEvent.contextMenu(screen.getByText('Session 1').closest('.group')!);
      fireEvent.click(screen.getByText('page.deleteSession'));
      expect(setPendingDeleteSessionId).toHaveBeenCalledWith('session-1');

      vi.advanceTimersByTime(10_000);
      expect(setPendingDeleteSessionId).not.toHaveBeenCalledWith(null);
    } finally {
      vi.useRealTimers();
    }

    const resetOnEscape = vi.fn();
    render(
      <Harness
        togglePinSession={vi.fn()}
        startEditSession={vi.fn()}
        pendingDeleteSessionId="session-1"
        resetDeleteConfirmation={resetOnEscape}
      />,
    );
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveAccessibleName(/Session 1/);
    expect(screen.getByRole('button', { name: 'page.cancelEdit' })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(resetOnEscape).toHaveBeenCalled();
  });
});

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DstuNode } from '@/dstu';

const { getFolderTreeMock, moveItemMock, dstuGetMock, dstuGetContentMock, getResourceLocationMock, getBreadcrumbsMock } = vi.hoisted(() => ({
  getFolderTreeMock: vi.fn(),
  moveItemMock: vi.fn(),
  dstuGetMock: vi.fn(),
  dstuGetContentMock: vi.fn(),
  getResourceLocationMock: vi.fn(),
  getBreadcrumbsMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string } | string) => {
      if (typeof opts === 'string') return opts;
      if (key.includes('folder.root')) return '根目录';
      if (key.includes('folderPicker.confirm') || key.includes('moveHere')) return '移动到此处';
      if (key.includes('cancel')) return '取消';
      if (key.includes('selectedTarget')) return '当前目标：';
      return opts?.defaultValue ?? key;
    },
  }),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    get: dstuGetMock,
    getContent: dstuGetContentMock,
  },
  folderApi: {
    getFolderTree: getFolderTreeMock,
    moveItem: moveItemMock,
    getBreadcrumbs: getBreadcrumbsMock,
  },
  pathApi: {
    getResourceLocation: getResourceLocationMock,
  },
}));

vi.mock('@/components/ui/DsDialog', () => ({
  DsDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DsDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DsDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DsDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/features/chat/context/vfsRefApi', () => ({ updatePathCacheV2: async () => ({ ok: true }) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { language: 'zh-CN' } }));
vi.mock('@/dstu/api', () => ({ dstu: {} }));
vi.mock('../../stores/desktopStore', () => ({ useDesktopStore: {} }));

vi.mock('@/hooks/useMotionPresence', () => ({
  readCssDurationMs: () => 0,
  useMotionPresence: (open: boolean) => ({ mounted: open, state: open ? 'entered' : 'exited' }),
}));

vi.mock('@/components/layout', () => ({
  useMobileSubviewChrome: () => false,
}));

import { BACK_PRIORITY, handleAndroidBack, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { createFinderStore } from '../../stores/finderStore';
import { finderUndoStack } from '../../utils/finderUndoStack';
import { handleFinderKeyDown } from '../finderKeyboardShortcuts';
import { confirmBatchMove } from '../moveActions';
import type { SidebarT } from '../sidebarConstants';
import { FinderMoveFolderDialog } from '../FinderMoveFolderDialog';
import { enrichQuickLookNode } from '../quickLookEnricher';

describe('S1-01(b)/(c) FinderMoveFolderDialog and quickLookEnricher', () => {
  beforeEach(() => {
    getFolderTreeMock.mockReset();
    dstuGetMock.mockReset();
    dstuGetContentMock.mockReset();
    getResourceLocationMock.mockReset();
    getBreadcrumbsMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders root and folders as selectable buttons with aria-selected and updates selected destination', async () => {
    getFolderTreeMock.mockResolvedValueOnce({
      ok: true,
      value: [
        {
          folder: { id: 'fld_math', title: '高数笔记' },
          children: [{ folder: { id: 'fld_sub', title: '微积分' }, children: [] }],
        },
      ],
    });
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <FinderMoveFolderDialog
        open
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
        title="移动到…"
      />,
    );

    const rootBtn = await screen.findByRole('button', { name: '根目录' });
    const mathBtn = screen.getByRole('button', { name: '高数笔记' });
    const subBtn = screen.getByRole('button', { name: '微积分' });

    expect(rootBtn).toHaveAttribute('aria-selected', 'true');
    expect(mathBtn).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('finder-move-selected-destination')).toHaveTextContent('根目录');

    fireEvent.click(subBtn);
    expect(subBtn).toHaveAttribute('aria-selected', 'true');
    expect(rootBtn).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('finder-move-selected-destination')).toHaveTextContent('微积分');

    fireEvent.click(screen.getByRole('button', { name: '移动到此处' }));
    expect(onConfirm).toHaveBeenCalledWith('fld_sub');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([false, true])('distinguishes identical destinations under different parents (inline=%s)', async inline => {
    const folder = (id: string, title: string) => ({
      folder: { id, title }, children: [{ folder: { id: id + '_child', title: '期末习题' }, children: [] }],
    });
    const first = '第一学期微积分实验课程学习资料-v01';
    const second = '第一学期微积分实验课程学习资料-v02';
    getFolderTreeMock.mockResolvedValueOnce({
      ok: true,
      value: [{ folder: { id: 'root', title: '数学' }, children: [folder('a', first), folder('b', second)] }],
    });
    const onConfirm = vi.fn();
    render(<FinderMoveFolderDialog open inline={inline} onOpenChange={vi.fn()} onConfirm={onConfirm} />);
    const targets = await screen.findAllByRole('button', { name: '期末习题' });
    expect(screen.getByRole('button', { name: second })).toHaveTextContent('-v02');
    fireEvent.click(targets[0]);
    const summary = screen.getByTestId('finder-move-selected-destination');
    const disclosure = summary.querySelector('summary')!;
    expect(disclosure).toHaveAccessibleName(`数学/${first}/期末习题`);
    fireEvent.click(disclosure);
    expect(summary.querySelector('details')).toHaveAttribute('open');
    expect(summary.querySelector('[data-selectable]')?.textContent).toBe(`数学/${first}/期末习题`);

    fireEvent.click(targets[1]);
    expect(summary.querySelector('details')).not.toHaveAttribute('open');
    expect(summary.querySelector('summary')).toHaveAccessibleName(`数学/${second}/期末习题`);
    expect(summary).not.toHaveTextContent(first);
    fireEvent.click(screen.getByRole('button', { name: '移动到此处' }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('b_child');
  });

  it('keeps native keys in the inline move dialog and moves only the original source', async () => {
    const items: DstuNode[] = ['exam_A', 'exam_B'].map(id => ({
      id, sourceId: id, name: id, type: 'exam', path: '/source/' + id, createdAt: 1, updatedAt: 2,
    }));
    const store = createFinderStore('inline-move');
    store.setState({ items, selectedIds: new Set(['exam_A']), lastSelectedId: 'exam_A' });
    const { selectAll, clearSelection, setSelectedIds, currentPath } = store.getState();
    const blocked = vi.fn();
    const host = React.createRef<HTMLDivElement>();
    const keyDown = (event: KeyboardEvent) => handleFinderKeyDown({
      containerRef: host, mode: 'fullscreen', finderStore: store, currentPath, displayedItems: items,
      selectedIds: store.getState().selectedIds, handleSelectAll: selectAll, handleClearSelection: clearSelection,
      canDeleteInCurrentView: true, handleBatchDelete: blocked, setQuickLookItem: blocked, quickLookItem: null,
      canvasLastSelectedId: null, handleCopySelection: blocked, handlePaste: blocked, handleDuplicateSelection: blocked,
      handleUndoLastOperation: blocked, canPasteHere: true, clipboardCount: 1, goUp: blocked,
      isMultiSelectMode: true, toggleMultiSelect: blocked, searchQuery: '', setSearchQuery: blocked,
    }, event);
    const move = (target: string | null) => confirmBatchMove({
      selectedIds: store.getState().selectedIds, moveTargetIds: null, items, clearSelection, setSelectedIds,
      setMoveTargetIds: vi.fn(), setIsBatchProcessing: vi.fn(), canRecordMoveUndo: false, moveUndoSourceFolderId: 'source',
      isMountedRef: { current: true }, t: ((key: string) => key) as SidebarT, handleRefresh: async () => {},
    }, target);
    moveItemMock.mockReset().mockResolvedValue({ ok: true });
    getFolderTreeMock.mockResolvedValue({
      ok: true,
      value: ['A', 'B'].map(id => ({
        folder: { id, title: '课程' + id }, children: [{ folder: { id: id + '1', title: '期末习题' }, children: [] }],
      })),
    });
    const close = vi.fn();
    const view = (open: boolean) => (
      <div ref={host}>
        <button>Move</button>
        <FinderMoveFolderDialog inline open={open} onConfirm={move} onOpenChange={close} />
      </div>
    );
    const { rerender } = render(view(false));
    const opener = screen.getByRole('button', { name: 'Move' });
    opener.focus();
    window.addEventListener('keydown', keyDown);
    finderUndoStack.push({ kind: 'rename', targetType: 'resource', id: 'exam_A', path: null, oldName: 'a', newName: 'b' });
    try {
      rerender(view(true));
      fireEvent.click((await screen.findAllByRole('button', { name: '期末习题' }))[1]);
      const dialog = screen.getByRole('dialog');
      const summary = dialog.querySelector('summary')!;
      summary.focus();
      const spaceAllowed = fireEvent.keyDown(summary, { key: ' ' });
      fireEvent.click(summary);
      const path = screen.getByText('课程B/期末习题');
      const viewport = path.closest<HTMLElement>('[tabindex="0"]')!;
      viewport.focus();
      const selectAllowed = fireEvent.keyDown(viewport, { key: 'a', ctrlKey: true });
      const cmdAllowed = fireEvent.keyDown(viewport, { key: 'a', metaKey: true });
      fireEvent.keyDown(path, { key: 'Delete' });
      fireEvent.keyDown(viewport, { key: 'z', ctrlKey: true });
      fireEvent.keyDown(viewport, { key: 'v', metaKey: true });
      fireEvent.click(screen.getByRole('button', { name: '移动到此处' }));
      await waitFor(() => expect(moveItemMock).toHaveBeenCalled());
      expect(moveItemMock.mock.calls.map(([, id, target]) => [id, target])).toEqual([['exam_A', 'B1']]);
      expect([spaceAllowed, selectAllowed, cmdAllowed]).toEqual([true, true, true]);
      expect(blocked).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledExactlyOnceWith(false);
      rerender(view(false));
      expect(opener).toHaveFocus();
      fireEvent.keyDown(opener, { key: 'a', ctrlKey: true });
      expect([...store.getState().selectedIds]).toEqual(['exam_A', 'exam_B']);
    } finally {
      window.removeEventListener('keydown', keyDown);
      finderUndoStack.clear();
    }
  });

  it('closes one layer per Escape or system back and respects newer overlays', async () => {
    getFolderTreeMock.mockResolvedValue({ ok: true, value: [] });
    const close = vi.fn();
    const parent = vi.fn();
    const view = () => (
      <div onKeyDown={parent}>
        <FinderMoveFolderDialog open inline onConfirm={vi.fn()} onOpenChange={open => close(open)} />
      </div>
    );
    const { rerender } = render(view());
    const root = await screen.findByRole('button', { name: '根目录' });
    const dialog = screen.getByRole('dialog');
    dialog.getClientRects = () => [dialog.getBoundingClientRect()] as unknown as DOMRectList;
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(root, { key: 'Escape', isComposing: true });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(root, { key: 'Escape' });
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
    expect(parent).not.toHaveBeenCalled();
    close.mockClear();
    const menu = vi.fn(() => true);
    const unregister = registerBackHandler(menu, BACK_PRIORITY.overlay);
    try {
      rerender(view());
      act(() => { expect(handleAndroidBack()).toBe(true); });
      expect(menu).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([false, true])('rejects a newly excluded destination or ancestor without falling back to root (inline=%s)', async inline => {
    getFolderTreeMock.mockResolvedValue({
      ok: true,
      value: [
        { folder: { id: 'B', title: '课程' }, children: [{ folder: { id: 'B1', title: '习题' }, children: [] }] },
        { folder: { id: 'C', title: '新目标' }, children: [] },
      ],
    });
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    const picker = (excludeFolderIds: string[]) => (
      <FinderMoveFolderDialog open inline={inline} excludeFolderIds={excludeFolderIds}
        onConfirm={onConfirm} onOpenChange={onOpenChange} />
    );
    const { rerender } = render(picker([]));
    const target = await screen.findByRole('button', { name: '习题' });
    const confirm = screen.getByRole('button', { name: '移动到此处' });
    fireEvent.click(target);
    expect(confirm).toBeEnabled();
    for (const id of ['B1', 'B']) {
      rerender(picker([id]));
      expect(target).toBeDisabled();
      expect(confirm).toBeDisabled();
      expect(screen.getByTestId('finder-move-selected-destination')).not.toHaveTextContent('根目录');
      fireEvent.click(confirm);
      expect(onConfirm).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
    }
    fireEvent.click(screen.getByRole('button', { name: '新目标' }));
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('C');
  });

  it('keeps the destination and its label in sync if the previous dialog loads late', async () => {
    const tree = (id: string) => ({ ok: true, value: [{ folder: { id, title: id }, children: [] }] });
    let finish!: () => void;
    getFolderTreeMock.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(tree('old'));
    })).mockResolvedValueOnce(tree('current'));
    const onConfirm = vi.fn();
    const dialog = (open: boolean) => (
      <FinderMoveFolderDialog open={open} onOpenChange={vi.fn()} onConfirm={onConfirm} />
    );
    const { rerender } = render(dialog(true));
    rerender(dialog(false));
    rerender(dialog(true));
    fireEvent.click(await screen.findByRole('button', { name: 'current' }));
    await act(async () => finish());
    expect(screen.getByTestId('finder-move-selected-destination')).toHaveTextContent('current');
    fireEvent.click(screen.getByRole('button', { name: '移动到此处' }));
    expect(onConfirm).toHaveBeenCalledWith('current');
  });

  it.each([false, true])('prevents an unintended root move and lets the user retry a failed tree (inline=%s)', async inline => {
    let finish!: () => void;
    getFolderTreeMock.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ok: true, value: [{ folder: { id: 'work', title: 'Work' }, children: [] }] });
    }));
    const onConfirm = vi.fn();
    render(<FinderMoveFolderDialog open inline={inline} onOpenChange={vi.fn()} onConfirm={onConfirm} />);
    await screen.findByText('offline');
    const confirm = screen.getByRole('button', { name: '移动到此处' });
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => finish());
    fireEvent.click(await screen.findByRole('button', { name: 'Work' }));
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith('work');
  });

  it('enriches QuickLook note with body preview, UTF-8 byte size, and human-readable folder path', async () => {
    const rawNote: DstuNode = {
      id: 'note_abc',
      sourceId: 'note_abc',
      path: '/note_abc',
      name: '线性代数要点',
      type: 'note',
      createdAt: 1,
      updatedAt: 2,
    };
    dstuGetMock.mockResolvedValueOnce({ ok: true, value: rawNote });
    dstuGetContentMock.mockResolvedValueOnce({ ok: true, value: '特征值与特征向量是矩阵分解的核心。' });
    getResourceLocationMock.mockResolvedValueOnce({ folderId: 'fld_1', folderPath: '/数学' });
    getBreadcrumbsMock.mockResolvedValueOnce({ ok: true, value: [{ id: 'fld_1', name: '数学' }] });

    const enriched = await enrichQuickLookNode(rawNote, {
      currentPath: { viewKind: 'folder', folderId: null, breadcrumbs: [], typeFilter: null } as never,
      t: ((_k: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? '根目录') as never,
    });

    expect(enriched.path).toBe('/根目录/数学/线性代数要点');
    expect(enriched.size).toBeGreaterThan(0);
    expect(enriched.metadata?.contentPreview).toBe('特征值与特征向量是矩阵分解的核心。');
  });
});

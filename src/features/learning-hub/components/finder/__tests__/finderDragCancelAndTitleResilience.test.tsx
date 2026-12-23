import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu/types';

// Capture DndContext handlers to drive deterministic dragStart -> dragOver -> cancel flows
// alongside real MouseSensor tests.
const capturedDndProps: {
  onDragStart?: (event: unknown) => void;
  onDragOver?: (event: unknown) => void;
  onDragEnd?: (event: unknown) => void;
  onDragCancel?: (event: unknown) => void;
} = {};

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: React.ComponentProps<typeof actual.DndContext>) => {
      capturedDndProps.onDragStart = props.onDragStart as (event: unknown) => void;
      capturedDndProps.onDragOver = props.onDragOver as (event: unknown) => void;
      capturedDndProps.onDragEnd = props.onDragEnd as (event: unknown) => void;
      capturedDndProps.onDragCancel = props.onDragCancel as (event: unknown) => void;
      return <actual.DndContext {...props} />;
    },
  };
});

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => ({
    getTotalSize: () => count * estimateSize(),
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * estimateSize(),
        size: estimateSize(),
      })),
    measure: vi.fn(),
    scrollToIndex: vi.fn(),
    scrollOffset: 0,
  }),
}));

vi.mock('@/i18n', () => ({ default: { language: 'zh-CN' } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string; count?: number; query?: string }) => {
      const map: Record<string, string> = {
        'common:delete_permanently': '彻底删除',
        'common:cancel': '取消',
        'common:close': '关闭',
        'common:back': '返回',
        'common:more': '更多',
        'folder.root': '学习资源',
        'finder.toolbar.new': '新建',
        'finder.toolbar.newFolder': '新建文件夹',
        'finder.toolbar.newTextbook': '导入资料…',
        'finder.toolbar.back': '返回',
        'finder.toolbar.forward': '前进',
        'finder.toolbar.more': '更多',
        'finder.search.placeholder': '搜索',
        'finder.search.placeholderDisabled': '搜索不可用',
        'finder.dragDrop.overlayText': '拖放目标',
        'finder.folderPicker.title': '移动到文件夹',
        'finder.folderPicker.root': '根目录',
        'finder.folderPicker.confirm': '移动到此处',
        'finder.quickLook.title': '快速预览',
        'finder.quickLook.sizeLabel': '大小',
        'finder.quickLook.updatedLabel': '修改时间',
        'finder.quickLook.pathLabel': '路径',
        'finder.quickLook.closeHint': '按 Esc 关闭',
        'finder.quickLook.open': '打开',
        'finder.contextMenu.restore': '恢复',
        'learningHub:finder.contextMenu.restore': '恢复',
        'finder.trash.confirmPermanentDelete': '确认彻底删除此项目？',
        'learningHub:finder.trash.confirmPermanentDelete': '确认彻底删除此项目？',
        'finder.empty.searchNoResults': `未找到「${opts?.query ?? ''}」`,
        'finder.empty.searchHint': '请尝试其他关键词',
      };
      return map[key] ?? opts?.defaultValue ?? key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
  useIsMobile: () => false,
}));
vi.mock('@/hooks/useKeyboardHeight', () => ({
  useKeyboardHeight: () => 0,
  getLayoutViewportObscuredHeight: () => 0,
}));
vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  registerBackHandler: () => () => {},
  BACK_PRIORITY: { overlay: 10 },
}));
vi.mock('@/components/layout', () => ({
  useMobileSubviewChrome: () => false,
}));
vi.mock('@/dstu', () => ({
  folderApi: {
    getFolderTree: vi.fn(),
  },
}));

import { folderApi } from '@/dstu';
import { FinderFileList } from '../FinderFileList';
import { FinderFileItem } from '../FinderFileItem';
import { FinderToolbar } from '../FinderToolbar';
import { FolderPickerDialog } from '../FolderPickerDialog';
import { FinderQuickLook } from '../FinderQuickLook';

const ADVERSARIAL_80_TITLE =
  '量子力学笔记<script>window.__finderXss=1</script>[2026/05]#重点?a=1&b=2🚀📚🎉_NoSpaceToken_88.md';

const sampleItems: DstuNode[] = [
  {
    id: 'folder_target',
    sourceId: 'folder_target',
    path: '/folder_target',
    name: '目标文件夹',
    type: 'folder',
    childCount: 2,
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now() - 60_000,
  },
  {
    id: 'file_dragged',
    sourceId: 'file_dragged',
    path: '/file_dragged',
    name: 'notes.md',
    type: 'note',
    size: 1024,
    createdAt: Date.now() - 100_000,
    updatedAt: Date.now() - 30_000,
  },
];

describe('Android touch with a fine primary pointer', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanup();
  });

  it.each(['list', 'grid'] as const)('opens a single %s menu on hold without opening or selecting the file', viewMode => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14)');
    vi.useFakeTimers();
    const onContextMenu = vi.fn();
    const onSelect = vi.fn();
    const onOpen = vi.fn();
    const { container } = render(<FinderFileList items={sampleItems} viewMode={viewMode} selectedIds={new Set()}
      onSelect={onSelect} onOpen={onOpen} onContextMenu={onContextMenu} isLoading={false} error={null} />);
    const row = container.querySelector('[data-item-id="file_dragged"]')!;
    const item = row.firstElementChild!;
    expect(row.querySelector('button[aria-label="更多"]')).toBeNull();
    const touch = { clientX: 88, clientY: 120 };
    fireEvent.pointerDown(item, { ...touch, pointerType: 'touch' });
    fireEvent.touchStart(item, { touches: [touch] });
    act(() => vi.advanceTimersByTime(500));
    expect(onContextMenu).toHaveBeenCalledWith(expect.objectContaining(touch), sampleItems[1]);
    fireEvent.contextMenu(item, touch);
    fireEvent.pointerUp(item);
    fireEvent.touchEnd(item);
    fireEvent.click(item, { detail: 1 });
    expect(onContextMenu).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();
    fireEvent.pointerDown(item, { ...touch, pointerType: 'touch' });
    fireEvent.pointerUp(item);
    fireEvent.click(item, { detail: 1 });
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('cancels a moving or interrupted hold and keeps the native menu on folders', () => {
    vi.useFakeTimers();
    const onContextMenu = vi.fn();
    const { container } = render(<FinderFileItem item={sampleItems[0]!} viewMode="grid" isSelected={false}
      onSelect={vi.fn()} onOpen={vi.fn()} onContextMenu={onContextMenu} />);
    const folder = container.firstElementChild!;
    // jsdom lacks PointerEvent. Preserve real coordinates on a bubbling mouse event.
    const pointerAt = (type: string, clientY: number) => fireEvent(folder, Object.assign(
      new MouseEvent(type, { bubbles: true, clientX: 56, clientY }), { pointerType: 'touch' },
    ));
    pointerAt('pointerdown', 96);
    pointerAt('pointermove', 150);
    act(() => vi.advanceTimersByTime(500));
    pointerAt('pointerdown', 96);
    fireEvent.pointerCancel(folder);
    act(() => vi.advanceTimersByTime(500));
    expect(onContextMenu).not.toHaveBeenCalled();
    fireEvent.contextMenu(folder, { clientX: 50, clientY: 80 });
    expect(onContextMenu).toHaveBeenCalledOnce();
  });

  it.each(['list', 'grid'] as const)('distinguishes same-name lecture files in %s search results', viewMode => {
    const items: DstuNode[] = [250, 350].map((size, index) => ({
      ...sampleItems[1]!, type: 'textbook', id: `tb_${index}`, sourceId: `tb_${index}`,
      path: `/tb_${index}`, name: '概率论期末讲义.pdf', size, metadata: { snippet: '条件概率' },
    }));
    const props = {
      viewMode, selectedIds: new Set<string>(), onSelect: vi.fn(), onOpen: vi.fn(),
      onContextMenu: vi.fn(), isLoading: false, error: null,
    };
    const { container, rerender } = render(<FinderFileList {...props} items={items} />);
    const label = (index: number) =>
      container.querySelector(`[data-item-id="tb_${index}"]`)?.getAttribute('aria-label');
    expect(label(0)).toBe('250 B · 概率论期末讲义.pdf');
    expect(label(1)).toBe('350 B · 概率论期末讲义.pdf');
    rerender(<FinderFileList {...props} items={items.map(item => ({ ...item, size: 350 })).reverse()} />);
    expect(label(0)).toBe('#1 · 概率论期末讲义.pdf');
    expect(label(1)).toBe('#2 · 概率论期末讲义.pdf');
    rerender(<FinderFileList {...props} items={items.slice(0, 1)} />);
    expect(label(0)).toBe('概率论期末讲义.pdf');
    expect(items[0]!.name).toBe('概率论期末讲义.pdf');
  });

  it.each(['list', 'grid'] as const)('cancels a touch drag before the long-press menu in %s', viewMode => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14)');
    const onContextMenu = vi.fn();
    const onContainerContextMenu = vi.fn();
    const onSpecialDrop = vi.fn();
    const { container } = render(
      <FinderFileList
        items={sampleItems}
        viewMode={viewMode}
        selectedIds={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onContextMenu={onContextMenu}
        onContainerContextMenu={onContainerContextMenu}
        specialDropTargets={[{ id: 'trash', label: '回收站' }]}
        onSpecialDrop={onSpecialDrop}
        isLoading={false}
        error={null}
      />,
    );
    const active = { id: 'file_dragged' };
    act(() => capturedDndProps.onDragStart?.({ active }));
    expect(container.querySelector('[data-finder-drag-drop-bar]')).not.toBeNull();
    fireEvent.contextMenu(screen.getByRole('listbox'));
    expect(onContextMenu).toHaveBeenCalledWith(expect.anything(), sampleItems[1]);
    expect(onContainerContextMenu).not.toHaveBeenCalled();
    expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();
    act(() => capturedDndProps.onDragEnd?.({ active, over: { id: 'special:trash' } }));
    expect(onSpecialDrop).not.toHaveBeenCalled();
  });

  it.each(['list', 'grid'] as const)('opens %s items on one tap but keeps explicit selection and trash safe', viewMode => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14)');
    const onOpen = vi.fn();
    const onSelect = vi.fn();
    const props = { item: sampleItems[0]!, viewMode, isSelected: false, onOpen, onSelect };
    const { rerender } = render(<FinderFileItem {...props} />);
    const name = () => screen.getByText('目标文件夹');
    fireEvent.click(name());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
    for (const options of [{ multiSelectMode: true }, { isTrashView: true }]) {
      rerender(<FinderFileItem {...props} {...options} />);
      fireEvent.click(name());
      fireEvent.doubleClick(name());
      expect(onSelect).toHaveBeenLastCalledWith('toggle');
      expect(onOpen).toHaveBeenCalledOnce();
    }
  });
});

describe('Finder drag-cancel ghost drop-indicator cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    capturedDndProps.onDragStart = undefined;
    capturedDndProps.onDragOver = undefined;
    capturedDndProps.onDragEnd = undefined;
    capturedDndProps.onDragCancel = undefined;
  });

  afterEach(() => {
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
    cleanup();
  });

  it.each(['list', 'grid'] as const)('keeps the %s folder in place until release, including a long hover', (viewMode) => {
    const onMoveItems = vi.fn();
    const onOpen = vi.fn();
    const extra = { ...sampleItems[1]!, id: 'other', sourceId: 'other' };
    const { container } = render(
      <FinderFileList items={[...sampleItems, extra]} viewMode={viewMode}
        selectedIds={new Set(['file_dragged', extra.id])} onSelect={vi.fn()} onOpen={onOpen}
        onContextMenu={vi.fn()} onMoveItems={onMoveItems}
        specialDropTargets={[{ id: 'favorites', label: '收藏' }]} isLoading={false} error={null} />,
    );
    const active = { id: 'file_dragged' };
    const over = { id: 'folder_target' };
    const row = container.querySelector('[data-item-id="folder_target"]')!;
    act(() => {
      capturedDndProps.onDragStart?.({ active });
      capturedDndProps.onDragOver?.({ active, over });
    });
    const bar = container.querySelector('[data-finder-drag-drop-bar]')!;
    expect(bar.closest('.absolute.bottom-0')).not.toBeNull();
    expect(row.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => vi.advanceTimersByTime(1500));
    expect(onOpen).not.toHaveBeenCalled();
    expect(onMoveItems).not.toHaveBeenCalled();
    act(() => capturedDndProps.onDragEnd?.({ active, over }));
    expect(onMoveItems).toHaveBeenCalledExactlyOnceWith(['file_dragged', 'other'], 'folder_target');
  });

  it.each(['list', 'grid'] as const)(
    'resets all drop-target borders, drop bar and highlights on Escape (even without code="Escape"), window blur, and dragend in %s view',
    (viewMode) => {
      const onMoveItem = vi.fn();
      const onOpen = vi.fn();

      const { container } = render(
        <FinderFileList
          items={sampleItems}
          viewMode={viewMode}
          selectedIds={new Set()}
          onSelect={vi.fn()}
          onOpen={onOpen}
          onContextMenu={vi.fn()}
          onMoveItem={onMoveItem}
          parentDropTargets={[{ id: null, label: '学习资源' }]}
          specialDropTargets={[{ id: 'trash', label: '回收站' }]}
          isLoading={false}
          error={null}
        />,
      );

      const getFolderRow = () =>
        container.querySelector<HTMLElement>('[data-item-id="folder_target"] > div');

      const startHoverOverFolder = () => {
        act(() => {
          capturedDndProps.onDragStart?.({ active: { id: 'file_dragged' } });
          capturedDndProps.onDragOver?.({
            active: { id: 'file_dragged' },
            over: { id: 'folder_target', data: { current: { type: 'folder', itemId: 'folder_target' } } },
          });
        });
        expect(getFolderRow()).toHaveAttribute('data-drop-target', 'true');
        expect(getFolderRow()?.className).toContain('outline-primary');
        expect(container.querySelector('[data-finder-drag-drop-bar]')).not.toBeNull();
      };

      // 1. Escape with empty code (remapped/synthetic key='Escape') must clear all ghost drop states
      startHoverOverFolder();
      fireEvent.keyDown(document, { key: 'Escape', code: '' });
      expect(getFolderRow()).not.toHaveAttribute('data-drop-target');
      expect(getFolderRow()).not.toHaveAttribute('data-spring-loading');
      expect(getFolderRow()?.className).not.toContain('outline-primary');
      expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();

      // No deferred navigation is allowed after cancellation.
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(onOpen).not.toHaveBeenCalled();
      expect(onMoveItem).not.toHaveBeenCalled();

      // 2. Window blur (Alt-Tab / pointer leaves window and focus lost) clears all drop highlights
      startHoverOverFolder();
      fireEvent.blur(window);
      expect(getFolderRow()).not.toHaveAttribute('data-drop-target');
      expect(getFolderRow()?.className).not.toContain('outline-primary');
      expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(onOpen).not.toHaveBeenCalled();

      // 3. Window dragend clears all drop highlights
      startHoverOverFolder();
      act(() => {
        window.dispatchEvent(new Event('dragend'));
      });
      expect(getFolderRow()).not.toHaveAttribute('data-drop-target');
      expect(getFolderRow()?.className).not.toContain('outline-primary');
      expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();

      // 4. pointercancel clears all drop highlights
      startHoverOverFolder();
      act(() => {
        window.dispatchEvent(new Event('pointercancel'));
      });
      expect(getFolderRow()).not.toHaveAttribute('data-drop-target');
      expect(getFolderRow()?.className).not.toContain('outline-primary');
      expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();
    },
  );

  it('cancels real FinderMouseSensor drag session on window blur, Escape, and outside-window mouse release (buttons=0)', () => {
    const onMoveItem = vi.fn();
    const { container } = render(
      <FinderFileList
        items={sampleItems}
        viewMode="list"
        selectedIds={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onContextMenu={vi.fn()}
        onMoveItem={onMoveItem}
        parentDropTargets={[{ id: null, label: '学习资源' }]}
        isLoading={false}
        error={null}
      />,
    );

    const draggedEl = container.querySelector<HTMLElement>('[data-item-id="file_dragged"]')!;
    expect(draggedEl).not.toBeNull();

    const activateMouseDrag = () => {
      fireEvent.mouseDown(draggedEl, { button: 0, buttons: 1, clientX: 20, clientY: 20 });
      fireEvent.mouseMove(document, { buttons: 1, clientX: 40, clientY: 40 });
      expect(container.querySelector('[data-finder-drag-drop-bar]')).not.toBeNull();
    };

    // Real sensor cancel via window blur
    activateMouseDrag();
    fireEvent.blur(window);
    expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();

    // Real sensor cancel via synthetic Escape without code='Escape'
    activateMouseDrag();
    fireEvent.keyDown(document, { key: 'Escape', code: '' });
    expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();

    // Real sensor cancel via mouse released outside window (buttons drops from 1 to 0 on re-entry)
    activateMouseDrag();
    fireEvent.mouseMove(document, { buttons: 0, clientX: 50, clientY: 50 });
    expect(container.querySelector('[data-finder-drag-drop-bar]')).toBeNull();

    expect(onMoveItem).not.toHaveBeenCalled();
  });

  it('clears marquee selection box on Escape and window blur', () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    try {
      const onSelectionChange = vi.fn();
      const { container } = render(
        <FinderFileList
          items={sampleItems}
          viewMode="list"
          selectedIds={new Set()}
          onSelect={vi.fn()}
          onOpen={vi.fn()}
          onContextMenu={vi.fn()}
          onSelectionChange={onSelectionChange}
          enableBoxSelect
          isLoading={false}
          error={null}
        />,
      );

      const listbox = container.querySelector<HTMLElement>('[role="listbox"]')!;
      // Start marquee selection on empty container space
      fireEvent.mouseDown(listbox, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.mouseMove(document, { clientX: 60, clientY: 60 });
      const hasMarqueeOverlay = () =>
        Array.from(document.body.children).some(
          (node) => node instanceof HTMLElement && node.style.zIndex === '9999',
        );
      expect(hasMarqueeOverlay()).toBe(true);

      // Escape immediately dismisses the marquee selection box
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(hasMarqueeOverlay()).toBe(false);

      // Window blur also dismisses an active marquee selection box
      fireEvent.mouseDown(listbox, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.mouseMove(document, { clientX: 60, clientY: 60 });
      expect(hasMarqueeOverlay()).toBe(true);
      fireEvent.blur(window);
      expect(hasMarqueeOverlay()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('80-char mixed CJK/Latin/Emoji/special-char title resilience in Finder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    expect(ADVERSARIAL_80_TITLE.length).toBeGreaterThanOrEqual(80);
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps FinderToolbar breadcrumbs truncated with title tooltip and right-side actions protected across modes', () => {
    const { rerender } = render(
      <FinderToolbar
        breadcrumbs={[
          { id: 'b1', name: '第一层<script>1</script>' },
          { id: 'b2', name: '第二层<>[]/#?&🚀' },
          { id: 'b3', name: ADVERSARIAL_80_TITLE },
        ]}
        onBreadcrumbClick={vi.fn()}
        createMenuItems={<div>menu</div>}
        onViewModeChange={vi.fn()}
        onSearchChange={vi.fn()}
        titlebarMode={false}
      />,
    );

    expect(document.querySelectorAll('script')).toHaveLength(0);
    expect((window as unknown as { __finderXss?: number }).__finderXss).toBeUndefined();

    const currentCrumb = screen.getByTitle(ADVERSARIAL_80_TITLE);
    expect(currentCrumb).toHaveTextContent(ADVERSARIAL_80_TITLE);
    expect(currentCrumb.className).toContain('min-w-0');
    expect(currentCrumb.className).toContain('flex-1');
    expect(currentCrumb.className).toContain('truncate');

    // Right-side create menu button stays visible inside a shrink-0 utility group
    const newBtn = screen.getByRole('button', { name: '新建' });
    expect(newBtn).toBeVisible();
    expect(newBtn.closest('.shrink-0')).not.toBeNull();

    // Also verify titlebarMode with empty breadcrumbs + long currentTitle
    rerender(
      <FinderToolbar
        breadcrumbs={[]}
        currentTitle={ADVERSARIAL_80_TITLE}
        onBreadcrumbClick={vi.fn()}
        createMenuItems={<div>menu</div>}
        titlebarMode="window"
      />,
    );
    const rootTitle = screen.getByTitle(ADVERSARIAL_80_TITLE);
    expect(rootTitle).toHaveTextContent(ADVERSARIAL_80_TITLE);
    expect(rootTitle.className).toContain('min-w-0');
    expect(rootTitle.className).toContain('truncate');
    expect(screen.getByRole('button', { name: '新建' })).toBeVisible();
  });

  it.each(['list', 'grid'] as const)(
    'safely renders 80-char adversarial titles in FinderFileItem (%s view) without script execution or hiding right-side actions',
    (viewMode) => {
      const adversarialNode: DstuNode = {
        id: 'adv_1',
        sourceId: 'adv_1',
        path: `/${ADVERSARIAL_80_TITLE}`,
        name: ADVERSARIAL_80_TITLE,
        type: 'note',
        size: 4096,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 30_000,
      };

      const onPermanentDelete = vi.fn();
      const { container } = render(
        <FinderFileItem
          item={adversarialNode}
          viewMode={viewMode}
          isSelected={false}
          onSelect={vi.fn()}
          onOpen={vi.fn()}
          onContextMenu={vi.fn()}
          isTrashView
          onRestore={vi.fn()}
          onPermanentDelete={onPermanentDelete}
        />,
      );

      // Zero <script> elements injected
      expect(document.querySelectorAll('script')).toHaveLength(0);
      expect((window as unknown as { __finderXss?: number }).__finderXss).toBeUndefined();

      // Title attribute exposes the full unescaped string for hover tooltips
      expect(container.querySelector(`[title="${CSS.escape(ADVERSARIAL_80_TITLE)}"]`)).not.toBeNull();
      expect(screen.getByText(ADVERSARIAL_80_TITLE)).toBeInTheDocument();

      if (viewMode === 'list') {
        const nameSpan = screen.getByText(ADVERSARIAL_80_TITLE);
        expect(nameSpan.className).toContain('min-w-0');
        expect(nameSpan.className).toContain('flex-1');
        expect(nameSpan.className).toContain('truncate');
      } else {
        const nameSpan = screen.getByText(ADVERSARIAL_80_TITLE);
        expect(nameSpan.className).toContain('break-words');
        expect(nameSpan.className).toContain('[overflow-wrap:anywhere]');
      }

      // Trash action button + inline confirm remain accessible and functional
      const deleteBtn = screen.getByTestId('finder-trash-permanent-delete');
      expect(deleteBtn).toBeVisible();
      fireEvent.click(deleteBtn);
      expect(screen.getByTestId('finder-trash-permanent-delete-confirm')).toBeVisible();
      fireEvent.click(screen.getByTestId('finder-trash-permanent-delete-confirm-action'));
      expect(onPermanentDelete).toHaveBeenCalledTimes(1);
    },
  );

  it('safely renders 80-char adversarial titles in FolderPickerDialog and FinderQuickLook', async () => {
    vi.mocked(folderApi.getFolderTree).mockResolvedValue({
      ok: true,
      value: [
        {
          folder: {
            id: 'f_adv',
            title: ADVERSARIAL_80_TITLE,
            parentId: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          children: [],
        },
      ],
    } as never);

    render(
      <>
        <FolderPickerDialog
          open
          onOpenChange={vi.fn()}
          onConfirm={vi.fn()}
          title={ADVERSARIAL_80_TITLE}
        />
        <FinderQuickLook
          item={{
            id: 'ql_adv',
            sourceId: 'ql_adv',
            path: `/${ADVERSARIAL_80_TITLE}`,
            name: ADVERSARIAL_80_TITLE,
            type: 'file',
            size: 512,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }}
          onClose={vi.fn()}
        />
      </>,
    );

    const folderLabel = await screen.findByTitle(ADVERSARIAL_80_TITLE, {
      selector: '[role="treeitem"] span',
    });
    expect(folderLabel).toHaveTextContent(ADVERSARIAL_80_TITLE);
    expect(folderLabel.className).toContain('min-w-0');
    expect(folderLabel.className).toContain('flex-1');
    expect(folderLabel.className).toContain('truncate');

    // QuickLook header title + zero injected <script> tags
    const quickLookHeader = document.querySelector('[data-finder-quick-look] [title]');
    expect(quickLookHeader).toHaveAttribute('title', ADVERSARIAL_80_TITLE);
    expect(quickLookHeader?.className).toContain('min-w-0');
    expect(quickLookHeader?.className).toContain('flex-1');
    expect(quickLookHeader?.className).toContain('truncate');
    expect(document.querySelectorAll('script')).toHaveLength(0);
  });
});

it('keeps focus in Quick Look, reserves Space for buttons and restores the opener', () => {
  const close = vi.fn();
  const launcher = render(<button>Preview item</button>).getByRole('button', { name: 'Preview item' });
  launcher.focus();
  const panel = render(
    <FinderQuickLook item={{
      id: 'preview', sourceId: 'preview', type: 'folder', path: '/folder', name: 'folder',
      createdAt: 1, updatedAt: 1,
    }} onOpen={vi.fn()} onClose={close} />,
  );
  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-finder-quick-look] button');
  expect(buttons[0]).toHaveFocus();
  fireEvent.keyDown(buttons[0], { key: 'Tab', shiftKey: true });
  expect(buttons[1]).toHaveFocus();
  expect(fireEvent.keyDown(buttons[1], { key: ' ' })).toBe(true);
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(buttons[1], { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
  panel.unmount();
  expect(launcher).toHaveFocus();
});

describe('Finder mixed input', () => {
  afterEach(cleanup);

  it('continues a pointer range from the moving edge and keeps focus on a virtual page change', () => {
    const items = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ ...sampleItems[1], id, name: id }));
    const change = vi.fn();
    const list = (ids: string[]) => (
      <FinderFileList
        items={items}
        viewMode="list"
        selectedIds={new Set(ids)}
        onSelect={vi.fn()}
        onSelectionChange={change}
        onOpen={vi.fn()}
        onContextMenu={vi.fn()}
        isLoading={false}
        error={null}
      />
    );
    const { container, rerender } = render(list([]));
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-item-id="${id}"] > div`)!;
    fireEvent.click(row('a'));
    rerender(list(['a']));
    fireEvent.click(row('d'), { shiftKey: true });
    rerender(list(['a', 'b', 'c', 'd']));
    fireEvent.keyDown(row('d'), { key: 'ArrowDown', shiftKey: true });
    expect(change).toHaveBeenLastCalledWith(new Set(['a', 'b', 'c', 'd', 'e']));
    expect(screen.getByRole('listbox')).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowUp', shiftKey: true });
    expect(change).toHaveBeenLastCalledWith(new Set(['a', 'b', 'c', 'd']));
  });

  it('keeps version and extension in a separate grid line with the full title available', () => {
    const name = '量子实验实验室安全培训操作规范与常见问题处理记录第六章附件_v09.pdf';
    render(
      <FinderFileItem
        item={{ ...sampleItems[1], name, type: 'file' }}
        viewMode="grid"
        isSelected={false}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );
    expect(screen.getByText('_v09.pdf').parentElement).toHaveAttribute('title', name);
  });
});

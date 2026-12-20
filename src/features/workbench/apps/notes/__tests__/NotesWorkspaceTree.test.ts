import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';
import type { VfsFolder } from '@/dstu/types/folder';
import { buildTree } from '../NotesWorkspaceApp';
import {
  applyTreeCustomReorder,
  readPersistedTreeCustomOrder,
  readPersistedTreeSortMode,
  sortWorkspaceTreeItems,
  TREE_CUSTOM_ORDER_ROOT_KEY,
  writePersistedTreeCustomOrder,
  writePersistedTreeSortMode,
} from '../workspaceTreeModel';
import { indexParentFolderIds, indexTreeItemsById } from '../tree/flatten';
import { ROW_HEIGHT_PX, type NotesWorkspaceTreeItem } from '../tree/types';
import { NotesWorkspaceTree } from '../tree/NotesWorkspaceTree';
import { rewriteWikiLinkTargets } from '../wikilinkRenameSync';

function folder(id: string, title: string, parentId: string | null = null): VfsFolder {
  return {
    id,
    parentId,
    title,
    isExpanded: true,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function note(id: string, name: string, updatedAt = 1): DstuNode {
  return {
    id,
    sourceId: id,
    path: `/${id}`,
    name,
    type: 'note',
    createdAt: 1,
    updatedAt,
  };
}

describe('Notes workspace tree', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('opens a touch row menu without dragging, selecting a command, or following the release click', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
    vi.stubGlobal('PointerEvent', undefined);
    const onOpen = vi.fn();
    const onContextMenuOpen = vi.fn();
    const items: NotesWorkspaceTreeItem[] = [{ id: 'chapter', kind: 'note', name: '第一章' }];
    render(React.createElement(NotesWorkspaceTree, {
      items,
      selectedId: null,
      expandedIds: new Set<string>(),
      onSelect: vi.fn(),
      onToggleExpand: vi.fn(),
      onOpen,
      onRename: vi.fn(),
      onContextMenuOpen,
      getMenuItems: () => [{ id: 'open', label: '打开笔记', onSelect: onOpen }],
    }));

    const row = screen.getByRole('treeitem', { name: /第一章/ });
    expect(row.querySelector('.nwt-row-more')).toBeNull();
    const label = screen.getByText('第一章');
    fireEvent.touchStart(label, { touches: [{ clientX: 115, clientY: 80 }] });
    const command = await screen.findByRole('menuitem', { name: '打开笔记' });
    expect(row).not.toHaveAttribute('data-dragging');
    fireEvent.touchEnd(label);
    fireEvent.click(label, { detail: 1 });
    expect(onContextMenuOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(command);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('keeps same-named folders separate by stable folder identity', () => {
    const first = folder('fld_a', 'Archive');
    const second = folder('fld_b', 'Archive');
    const firstNote = note('note_a', 'First');
    const secondNote = note('note_b', 'Second');
    const tree = buildTree(
      [firstNote, secondNote],
      [first, second],
      new Map([
        ['note:note_a', first.id],
        ['note:note_b', second.id],
      ]),
    );

    const folders = [...tree.folders.values()];
    expect(folders).toHaveLength(2);
    expect(folders.map((item) => item.id).sort()).toEqual(['fld_a', 'fld_b']);
    expect(folders.find((item) => item.id === 'fld_a')?.resources.map((item) => item.id)).toEqual(['note_a']);
    expect(folders.find((item) => item.id === 'fld_b')?.resources.map((item) => item.id)).toEqual(['note_b']);
  });

  it('aligns ROW_HEIGHT_PX to 30 and builds O(1) tree lookup maps for 5k-scale trees', () => {
    expect(ROW_HEIGHT_PX).toBe(30);
    const items: NotesWorkspaceTreeItem[] = [
      {
        id: 'fld_math',
        kind: 'folder',
        name: '数学',
        children: [
          { id: 'note_1', kind: 'note', name: '极限', updatedAt: 10 },
          { id: 'note_2', kind: 'note', name: '导数', updatedAt: 30 },
        ],
      },
    ];
    const byId = indexTreeItemsById(items);
    const parentById = indexParentFolderIds(items);
    expect(byId.get('note_2')?.name).toBe('导数');
    expect(parentById.get('fld_math')).toBeNull();
    expect(parentById.get('note_2')).toBe('fld_math');
  });

  it('sorts tree items by name, updatedAt, or persisted manual sibling order without bouncing back', () => {
    const rawItems: NotesWorkspaceTreeItem[] = [
      { id: 'note_c', kind: 'note', name: 'Charlie', updatedAt: 100 },
      { id: 'fld_z', kind: 'folder', name: 'Zeta Folder', updatedAt: 5, children: [] },
      { id: 'note_a', kind: 'note', name: 'Alpha', updatedAt: 300 },
      { id: 'note_b', kind: 'note', name: 'Bravo', updatedAt: 200 },
    ];

    const byName = sortWorkspaceTreeItems(rawItems, { sortMode: 'name' });
    expect(byName.map((item) => item.id)).toEqual(['fld_z', 'note_a', 'note_b', 'note_c']);

    const byUpdated = sortWorkspaceTreeItems(rawItems, { sortMode: 'updated' });
    expect(byUpdated.map((item) => item.id)).toEqual(['fld_z', 'note_a', 'note_b', 'note_c']);

    writePersistedTreeSortMode('manual');
    expect(readPersistedTreeSortMode()).toBe('manual');

    const reordered = applyTreeCustomReorder({
      items: byName,
      customOrder: {},
      dragIds: ['note_c'],
      targetId: 'note_a',
      position: 'before',
    });
    writePersistedTreeCustomOrder(reordered);
    const persistedOrder = readPersistedTreeCustomOrder();
    expect(persistedOrder[TREE_CUSTOM_ORDER_ROOT_KEY]).toBeDefined();

    const byManual = sortWorkspaceTreeItems(rawItems, {
      sortMode: 'manual',
      customOrder: persistedOrder,
    });
    expect(byManual.map((item) => item.id)).toEqual(['fld_z', 'note_c', 'note_a', 'note_b']);
  });

  it('preserves multi-selection on right-click context menu and forwards all selected items for batch trash', () => {
    const items: NotesWorkspaceTreeItem[] = [
      { id: 'note_1', kind: 'note', name: '第一章' },
      { id: 'note_2', kind: 'note', name: '第二章' },
      { id: 'note_3', kind: 'note', name: '第三章' },
    ];
    const onSelect = vi.fn();
    const onSelectionChange = vi.fn();
    const getMenuItems = vi.fn((
      _target: NotesWorkspaceTreeItem,
      helpers: { beginRename: () => void; selectedItems?: readonly NotesWorkspaceTreeItem[] },
    ) => [
      {
        id: 'delete-many',
        label: `批量移至回收站 (${helpers.selectedItems?.length ?? 0})`,
        danger: true,
        onSelect: vi.fn(),
      },
    ]);

    render(
      React.createElement(NotesWorkspaceTree, {
        items,
        selectedId: 'note_1',
        expandedIds: new Set<string>(),
        onSelect,
        onSelectionChange,
        onToggleExpand: vi.fn(),
        onOpen: vi.fn(),
        onRename: vi.fn(),
        getMenuItems,
      }),
    );

    const row1 = screen.getByRole('treeitem', { name: /第一章/ });
    const row2 = screen.getByRole('treeitem', { name: /第二章/ });
    fireEvent.click(row1);
    fireEvent.click(row2, { ctrlKey: true });
    expect(onSelectionChange).toHaveBeenLastCalledWith(['note_1', 'note_2']);

    onSelect.mockClear();
    onSelectionChange.mockClear();
    fireEvent.contextMenu(row1, { clientX: 120, clientY: 80 });

    // 右键已处于多选集合中的条目时，绝不能把多选冲掉退化为单选
    expect(onSelect).not.toHaveBeenCalled();
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(getMenuItems).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'note_1' }),
      expect.objectContaining({
        selectedItems: expect.arrayContaining([
          expect.objectContaining({ id: 'note_1' }),
          expect.objectContaining({ id: 'note_2' }),
        ]),
      }),
    );
    expect(screen.getByText('批量移至回收站 (2)')).toBeInTheDocument();
  });

  it('rewrites path-qualified and .md-suffixed wikilinks during note rename while keeping ID links intact', () => {
    const knownNotes = [
      { id: 'note_target', title: '旧标题' },
      { id: 'note_other', title: '其他笔记' },
    ];
    const markdown = [
      '普通 [[旧标题]]',
      '带路径 [[高数/第三章/旧标题]]',
      '带扩展名 [[旧标题.md]]',
      '全修饰 [[高数/旧标题.md#核心定理|定理别名]]',
      'ID 链接 [[note_target]] 不应改写',
    ].join('\n');

    const { content, rewritten } = rewriteWikiLinkTargets(markdown, {
      noteId: 'note_target',
      oldTitle: '旧标题',
      newTitle: '新标题',
      knownNotes,
    });

    expect(rewritten).toBe(4);
    expect(content).toBe([
      '普通 [[新标题]]',
      '带路径 [[高数/第三章/新标题]]',
      '带扩展名 [[新标题.md]]',
      '全修饰 [[高数/新标题.md#核心定理|定理别名]]',
      'ID 链接 [[note_target]] 不应改写',
    ].join('\n'));
  });
});

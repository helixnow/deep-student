import React from 'react';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SidebarCanvasBar, type SidebarCanvasBarProps } from '../SidebarCanvasBars';

function makeProps(): SidebarCanvasBarProps {
  return {
    t: ((key: string) => key) as SidebarCanvasBarProps['t'],
    isSmallScreen: false,
    historyIndex: 1,
    history: [
      { viewKind: 'folder', breadcrumbs: [], folderId: null, typeFilter: null },
      { viewKind: 'folder', breadcrumbs: [], folderId: 'math', typeFilter: null },
    ],
    displayBreadcrumbs: [{ id: 'math', name: '高等数学', dstuPath: '/高等数学' }],
    goBack: vi.fn(),
    goForward: vi.fn(),
    jumpToBreadcrumb: vi.fn(),
    isMultiSelectMode: false,
    selectedIds: new Set(),
    items: [{ id: 'a', sourceId: 'a', path: '/a', type: 'note', name: 'a', createdAt: 0, updatedAt: 0 }],
    canAddToChatInCurrentView: true,
    isBatchProcessing: false,
    isInjecting: false,
    handleBatchAddToChat: vi.fn(async () => {}),
    handleClearSelection: vi.fn(),
    handleSelectAll: vi.fn(),
    toggleMultiSelect: vi.fn(),
    onClose: vi.fn(),
  };
}

afterEach(cleanup);

describe('SidebarCanvasBar', () => {
  it('moves navigation and selection to the desktop title bar without a second close button', () => {
    const props = makeProps();
    const host = document.createElement('div');
    const titleBar = within(host);
    const windowGesture = vi.fn();
    const { container, rerender } = render(
      <div onPointerDown={windowGesture} onDoubleClick={windowGesture}>
        <SidebarCanvasBar {...props} toolbarHost={host} />
      </div>,
    );
    expect(container.querySelector('button')).toBeNull();
    expect(titleBar.queryByTitle('common:close')).toBeNull();
    const back = titleBar.getByTitle('finder.toolbar.back');
    expect(back.closest('[data-wb-no-drag]')).not.toBeNull();
    fireEvent.pointerDown(back);
    fireEvent.doubleClick(back);
    expect(windowGesture).not.toHaveBeenCalled();
    fireEvent.click(back);
    expect(props.goBack).toHaveBeenCalledOnce();
    fireEvent.click(titleBar.getByTitle('finder.canvas.multiSelect'));
    expect(props.toggleMultiSelect).toHaveBeenCalledOnce();

    rerender(<SidebarCanvasBar {...props} toolbarHost={host} isMultiSelectMode selectedIds={new Set(['a'])} />);
    expect(titleBar.queryByTitle('common:close')).toBeNull();
    fireEvent.click(titleBar.getByText('finder.canvas.addToChat'));
    expect(props.handleBatchAddToChat).toHaveBeenCalledOnce();
    fireEvent.click(titleBar.getByTitle('finder.batch.deselectAll'));
    expect(props.handleClearSelection).toHaveBeenCalledOnce();
  });

  it('retains inline controls on mobile and in standalone mode when the host is absent', () => {
    const props = makeProps();
    const { getByTitle, rerender } = render(<SidebarCanvasBar {...props} toolbarHost={null} />);
    fireEvent.click(getByTitle('common:close'));
    rerender(<SidebarCanvasBar {...props} isSmallScreen />);
    fireEvent.click(getByTitle('common:close'));
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });
});

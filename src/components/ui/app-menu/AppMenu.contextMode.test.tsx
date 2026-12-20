import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CommonTooltip } from '../../shared/CommonTooltip';
import { OverlayCoordinatorProvider } from '../../shared/OverlayCoordinator';
import { AppMenu, AppMenuContent, AppMenuGroup, AppMenuItem, AppMenuTrigger } from './AppMenu';

describe('AppMenu context mode', () => {
  it('dismisses the previous row on touch even when no mouse click follows', () => {
    render(
      <div data-testid="rows">
        {['First', 'Second'].map(title => (
          <AppMenu key={title} mode="context">
            <AppMenuTrigger asChild longPress><button>{title}</button></AppMenuTrigger>
            <AppMenuContent><AppMenuItem>Move {title}</AppMenuItem></AppMenuContent>
          </AppMenu>
        ))}
      </div>,
    );
    const second = screen.getByText('Second');
    fireEvent.contextMenu(screen.getByText('First'));
    fireEvent.touchStart(second, { touches: [{ clientX: 30, clientY: 100 }] });
    expect(screen.getByText('First')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.contextMenu(second, { clientX: 30, clientY: 100 });
    fireEvent.touchEnd(second);
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Move Second');
    fireEvent.scroll(menu);
    expect(second).toHaveAttribute('aria-expanded', 'true');
    fireEvent.scroll(screen.getByTestId('rows'));
    expect(second).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the first action clear of a wrapped storage reminder, including after dismissal', () => {
    const root = document.documentElement.style;
    root.setProperty('--mobile-storage-warning-height', '72px');
    try {
      render(
        <AppMenu mode="context">
          <AppMenuTrigger>Session</AppMenuTrigger>
          <AppMenuContent collisionPadding={8}><AppMenuItem>Rename</AppMenuItem></AppMenuContent>
        </AppMenu>,
      );
      fireEvent.contextMenu(screen.getByText('Session'), { clientY: 20 });
      const menu = screen.getByRole('menu');
      expect(menu).toHaveStyle({ top: '80px' });
      root.removeProperty('--mobile-storage-warning-height');
      fireEvent(window, new Event('deepstudent:storage-warning-resize'));
      expect(menu).toHaveStyle({ top: '20px' });
    } finally {
      root.removeProperty('--mobile-storage-warning-height');
    }
  });

  it('opens once for a touch hold and lets the next tap reach the row', () => {
    vi.useFakeTimers();
    try {
      const openItem = vi.fn();
      const onChange = vi.fn();
      render(
        <AppMenu mode="context" onOpenChange={onChange}>
          <AppMenuTrigger asChild longPress>
            <button onClick={openItem}>Lecture</button>
          </AppMenuTrigger>
          <AppMenuContent><AppMenuItem>Move</AppMenuItem></AppMenuContent>
        </AppMenu>,
      );
      const row = screen.getByText('Lecture');
      const point = { clientX: 87, clientY: 92 };
      fireEvent.touchStart(row, { touches: [point] });
      act(() => vi.advanceTimersByTime(450));
      fireEvent.contextMenu(row, point);
      expect(fireEvent.touchEnd(row, { cancelable: true })).toBe(false);
      fireEvent.click(row, { detail: 1 });
      expect(screen.getByRole('menu')).toBeVisible();
      expect(openItem).not.toHaveBeenCalled();
      expect(onChange.mock.calls).toEqual([[true]]);
      fireEvent.touchStart(row, { touches: [point] });
      fireEvent.touchEnd(row);
      fireEvent.click(row, { detail: 1 });
      expect(openItem).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves secondary controls, scrolling, and mouse holds alone', () => {
    vi.useFakeTimers();
    try {
      const toggle = vi.fn();
      render(
        <AppMenu mode="context">
          <AppMenuTrigger asChild longPress>
            <div>
              <button data-long-press-target>Read</button>
              <button onClick={toggle}>Star</button>
            </div>
          </AppMenuTrigger>
          <AppMenuContent><AppMenuItem>Archive</AppMenuItem></AppMenuContent>
        </AppMenu>,
      );
      const title = screen.getByText('Read');
      const star = screen.getByText('Star');
      const touch = { touches: [{ clientX: 11, clientY: 33 }] };
      const hold = () => act(() => vi.advanceTimersByTime(500));
      fireEvent.touchStart(star, touch);
      hold();
      fireEvent.touchEnd(star);
      fireEvent.click(star, { detail: 1 });
      expect(toggle).toHaveBeenCalledOnce();
      fireEvent.touchStart(title, touch);
      fireEvent.touchMove(title, { touches: [{ clientX: 11, clientY: 68 }] });
      hold();
      fireEvent.touchEnd(title);
      fireEvent(title, Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerType: 'mouse' }));
      hold();
      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.touchStart(title, touch);
      hold();
      expect(screen.getByRole('menu')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens only on right click, not on left click', () => {
    render(
      <AppMenu mode="context">
        <AppMenuTrigger asChild>
          <div>Trigger</div>
        </AppMenuTrigger>
        <AppMenuContent>
          <AppMenuGroup>
            <AppMenuItem>Rename</AppMenuItem>
          </AppMenuGroup>
        </AppMenuContent>
      </AppMenu>
    );

    fireEvent.click(screen.getByText('Trigger'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.contextMenu(screen.getByText('Trigger'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.getByText('Rename')).toBeInTheDocument();
  });

  it('uses the click as bottom-left anchor when the menu cannot expand downward', () => {
    render(
      <AppMenu mode="context">
        <AppMenuTrigger asChild>
          <div>Bottom trigger</div>
        </AppMenuTrigger>
        <AppMenuContent>
          <AppMenuItem>Open</AppMenuItem>
        </AppMenuContent>
      </AppMenu>
    );

    const clickY = window.innerHeight - 20;
    fireEvent.contextMenu(screen.getByText('Bottom trigger'), {
      clientX: 320,
      clientY: clickY,
    });
    const menu = screen.getByRole('menu');
    Object.defineProperties(menu, {
      offsetWidth: { configurable: true, value: 180 },
      offsetHeight: { configurable: true, value: 200 },
    });
    fireEvent.resize(window);

    expect(menu).toHaveStyle({ left: '320px', top: `${clickY - 200}px` });
    expect(menu).toHaveClass('app-menu-origin-bottom');
  });

  it('suppresses trigger tooltips while the menu is open', () => {
    render(
      <OverlayCoordinatorProvider>
        <AppMenu>
          <CommonTooltip content="更多菜单" delay={0}>
            <AppMenuTrigger asChild>
              <button type="button">更多</button>
            </AppMenuTrigger>
          </CommonTooltip>
          <AppMenuContent>
            <AppMenuGroup>
              <AppMenuItem>Rename</AppMenuItem>
            </AppMenuGroup>
          </AppMenuContent>
        </AppMenu>
      </OverlayCoordinatorProvider>
    );

    const trigger = screen.getByRole('button', { name: '更多' });
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent('更多菜单');

    fireEvent.click(trigger);

    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});

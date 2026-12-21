import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initAndroidSafeArea } from '@/utils/platform';
import {
  AppMenu, AppMenuContent, AppMenuItem, AppMenuSub, AppMenuSubContent, AppMenuSubTrigger, AppMenuTrigger,
} from './AppMenu';

function landscape() {
  const viewport = Object.assign(new EventTarget(), { width: 844, height: 390, offsetLeft: 0, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  window.__DEEP_STUDENT_PENDING_SAFE_AREA__ = [0, 0, 44, 0];
  initAndroidSafeArea();
  return viewport;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.__DEEP_STUDENT_SET_SAFE_AREA__;
  document.documentElement.removeAttribute('style');
});

function measure(menu: HTMLElement, width: number, height: number) {
  Object.defineProperties(menu, {
    offsetWidth: { configurable: true, value: width },
    offsetHeight: { configurable: true, value: height },
  });
  fireEvent.resize(window);
}

describe('AppMenu visible area', () => {
  it('keeps the context pointer in layout coordinates across cutout changes and viewport pans', () => {
    const viewport = landscape();
    render(
      <AppMenu mode="context">
        <AppMenuTrigger>行</AppMenuTrigger>
        <AppMenuContent maxHeight={600}>
          <AppMenuItem>View details</AppMenuItem>
        </AppMenuContent>
      </AppMenu>,
    );
    fireEvent.contextMenu(screen.getByText('行'), { clientX: 12, clientY: 196 });
    const menu = screen.getByRole('menu');
    measure(menu, 180, 600);
    expect(menu.style.left).toBe('52px');
    expect(menu.style.maxHeight).toContain('374px');
    act(() => {
      window.__DEEP_STUDENT_SET_SAFE_AREA__!(0, 0, 0, 44);
      Object.assign(viewport, { offsetLeft: 240, width: 310 });
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(menu.style.left).toBe('248px');
    expect(menu.style.getPropertyValue('--app-menu-available-width')).toBe('250px');
    fireEvent.contextMenu(screen.getByText('行'), { clientX: 536, clientY: 80 });
    expect(menu.style.left).toBe('318px');
  });

  it('limits both levels in an offset viewport and gives a covered parent a route back', () => {
    const viewport = landscape();
    Object.assign(viewport, { width: 360, offsetLeft: 180 });
    render(
      <AppMenu>
        <AppMenuTrigger>更多</AppMenuTrigger>
        <AppMenuContent width={460}>
          <AppMenuSub openOnClick>
            <AppMenuSubTrigger>Move to group</AppMenuSubTrigger>
            <AppMenuSubContent style={{ width: 400 }}><AppMenuItem>Other</AppMenuItem></AppMenuSubContent>
          </AppMenuSub>
        </AppMenuContent>
      </AppMenu>,
    );
    const trigger = screen.getByRole('button');
    trigger.parentElement!.getBoundingClientRect = () => new DOMRect(218, 24, 44, 44);
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    measure(menu, 460, 120);
    expect(menu.style.left).toBe('232px');
    const folder = screen.getByRole('menuitem', { name: 'Move to group' });
    folder.getBoundingClientRect = () => new DOMRect(240, 90, 282, 44);
    fireEvent.click(folder);
    const child = screen.getByRole('menu', { name: 'Move to group' });
    measure(child, 400, 300);
    expect(child.style.left).toBe('232px');
    expect(child.style.getPropertyValue('--app-menu-available-width')).toBe('300px');
    const back = child.querySelector<HTMLElement>('.app-menu-sub-back');
    expect(back).toHaveAccessibleName();
    fireEvent.click(back!);
    expect(folder).toHaveFocus();
    expect(screen.getAllByRole('menu')).toEqual([menu]);
  });

  it('places both levels in the owner overlay above the dialog and honours an existing trigger id', async () => {
    render(
      <div data-overlay-container="true" data-testid="overlay">
        <div role="dialog" style={{ zIndex: 3001 }}>
          <AppMenu>
            <AppMenuTrigger asChild><button id="font">Font</button></AppMenuTrigger>
            <AppMenuContent>
              <AppMenuSub>
                <AppMenuSubTrigger>Family</AppMenuSubTrigger>
                <AppMenuSubContent><AppMenuItem>Serif</AppMenuItem></AppMenuSubContent>
              </AppMenuSub>
            </AppMenuContent>
          </AppMenu>
        </div>
      </div>,
    );
    const trigger = screen.getByRole('button');
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const menu = screen.getByRole('menu', { name: 'Font' });
    const folder = screen.getByRole('menuitem', { name: 'Family' });
    fireEvent.keyDown(folder, { key: 'ArrowRight' });
    const child = screen.getByRole('menu', { name: 'Family' });
    expect(menu.parentElement).toBe(screen.getByTestId('overlay'));
    expect(child.parentElement).toBe(menu.parentElement);
    expect(Number(menu.style.zIndex)).toBeGreaterThan(3001);
    expect(Number(child.style.zIndex)).toBeGreaterThan(Number(menu.style.zIndex));
    const item = screen.getByRole('menuitem', { name: 'Serif' });
    await waitFor(() => expect(item).toHaveFocus());
    fireEvent.keyDown(item, { key: 'Escape' });
    expect(folder).toHaveFocus();
    fireEvent.keyDown(folder, { key: 'Escape' });
    expect(trigger).toHaveFocus();
  });

  it('limits caller widths only on collision and reveals focus again after a viewport resize', async () => {
    const viewport = landscape();
    render(
      <AppMenu>
        <AppMenuTrigger>Models</AppMenuTrigger>
        <AppMenuContent maxHeight={370} style={{ minWidth: 240, maxWidth: 'none' }}>
          <AppMenuItem checked>Current model</AppMenuItem>
        </AppMenuContent>
      </AppMenu>,
    );
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    const menu = screen.getByRole('menu');
    const item = screen.getByRole('menuitem');
    measure(menu, 320, 370);
    await waitFor(() => expect(item).toHaveFocus());
    item.scrollIntoView = vi.fn();
    expect(menu.style.maxWidth).toBe('none');
    act(() => {
      Object.assign(viewport, { width: 246, height: 188, offsetLeft: 175, offsetTop: 48, scale: 2 });
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(menu.style.minWidth).toBe('186px');
    expect(menu.style.maxWidth).toBe('186px');
    expect(item).toHaveFocus();
    expect(item.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }));
    fireEvent.scroll(menu);
    expect(item.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('tracks a layout shift, dismisses a clipped trigger and disconnects its observers', () => {
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal('IntersectionObserver', class {
      private target?: Element;
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.target = target;
        observers.set(target, this.callback);
      }
      disconnect() {
        if (this.target) observers.delete(this.target);
      }
    });
    const notify = (target: Element, visible: boolean) => act(() => {
      observers.get(target)!([{
        target, isIntersecting: visible, intersectionRatio: Number(visible),
      } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    landscape();
    render(
      <AppMenu>
        <AppMenuTrigger>Actions</AppMenuTrigger>
        <AppMenuContent><AppMenuItem>Rename</AppMenuItem></AppMenuContent>
      </AppMenu>,
    );
    const button = screen.getByRole('button');
    const anchor = button.parentElement!;
    let x = 100;
    anchor.getBoundingClientRect = button.getBoundingClientRect = () => new DOMRect(x, 24, 80, 44);
    fireEvent.click(button);
    const menu = screen.getByRole('menu');
    expect(menu.style.left).toBe('100px');
    x = 275;
    notify(anchor, true);
    expect(menu.style.left).toBe('275px');
    notify(button, false);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(observers.size).toBe(0);
  });
});

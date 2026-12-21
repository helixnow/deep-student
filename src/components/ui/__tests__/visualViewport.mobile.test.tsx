import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { initAndroidSafeArea } from '@/utils/platform';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '../app-menu/AppMenu';
import { getVisualViewportSize } from '../visualViewport';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.__DEEP_STUDENT_SET_SAFE_AREA__;
  document.documentElement.removeAttribute('style');
});

it('positions a portaled menu inside the panned viewport and counts the bottom bar only where visible', () => {
  const root = document.documentElement;
  const viewport = Object.assign(new EventTarget(), { width: 360, height: 800, offsetTop: 0 });
  vi.stubGlobal('visualViewport', viewport);
  vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(800);
  window.__DEEP_STUDENT_PENDING_SAFE_AREA__ = [24, 24, 0, 0];
  initAndroidSafeArea();
  root.style.setProperty('--mobile-storage-warning-height', '72px');
  const { unmount } = render(
    <AppMenu mode="context">
      <AppMenuTrigger>Session</AppMenuTrigger>
      <AppMenuContent collisionPadding={8}>
        <AppMenuItem>重命名 / Rename this session</AppMenuItem>
      </AppMenuContent>
    </AppMenu>,
  );
  fireEvent.contextMenu(screen.getByText('Session'), { clientX: 36, clientY: 20 });
  const menu = screen.getByRole('menu');
  const room = () => menu.style.getPropertyValue('--app-menu-available-height');
  expect(menu.style.top).toBe('80px');
  expect(room()).toBe('688px');
  act(() => {
    viewport.height = 360;
    viewport.offsetTop = 120;
    viewport.dispatchEvent(new Event('scroll'));
  });
  expect(menu.style.top).toBe('152px');
  expect(room()).toBe('320px');
  act(() => window.__DEEP_STUDENT_SET_SAFE_AREA__!(0, 0, 36, 0));
  expect(menu.style.top).toBe('128px');
  expect(room()).toBe('344px');
  const remove = vi.spyOn(viewport, 'removeEventListener');
  unmount();
  expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function));
  expect(remove).toHaveBeenCalledWith('resize', expect.any(Function));
});

it('falls back to layout dimensions if the visual viewport is temporarily unusable', () => {
  vi.stubGlobal('visualViewport', { width: 0, height: Number.NaN });
  expect(getVisualViewportSize()).toEqual({ width: window.innerWidth, height: window.innerHeight });
});

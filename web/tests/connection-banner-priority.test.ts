// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import {
  hideConnectionBanner, hidePwaInstallOption, hideSwUpdateAvailable, showOfflineWaiting, showPwaInstallOption, showSwUpdateAvailable,
} from '../client/connectionBanner.ts';

it('keeps installation and connection notices clear of the current composer', () => {
  const resize = (detail: string | null) => window.dispatchEvent(new CustomEvent('ds:composer-dock-height', { detail }));
  resize('132px');
  showPwaInstallOption(vi.fn(), vi.fn());
  const stack = document.querySelector<HTMLElement>('.ds-webui-pill-stack')!;
  expect(stack.style.getPropertyValue('--ds-composer-space')).toBe('132px');
  showOfflineWaiting(vi.fn());
  resize('240px');
  hideConnectionBanner();
  expect(stack.style.getPropertyValue('--ds-composer-space')).toBe('240px');
  resize(null);
  expect(stack.style.getPropertyValue('--ds-composer-space')).toBe('0px');
  hidePwaInstallOption();
});

it('defers pending PWA actions until the connection notice clears, including updates arriving offline', () => {
  const install = vi.fn();
  showPwaInstallOption(install, vi.fn());
  const stack = document.querySelector<HTMLElement>('.ds-webui-pill-stack')!;
  expect(stack.hidden).toBe(false);
  showOfflineWaiting(vi.fn());
  expect(stack.hidden).toBe(true);
  showSwUpdateAvailable(vi.fn());
  expect(stack.hidden).toBe(true);
  expect(stack.children.length).toBe(2);
  hideConnectionBanner();
  expect(stack.hidden).toBe(false);
  expect(install).not.toHaveBeenCalled();
  hidePwaInstallOption();
  hideSwUpdateAvailable();
});

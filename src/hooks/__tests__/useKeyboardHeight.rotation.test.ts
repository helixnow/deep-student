import { afterEach, expect, it, vi } from 'vitest';
import { ensureKeyboardTracking, getKeyboardHeight, getKeyboardInset } from '../useKeyboardHeight';

vi.mock('@/utils/platform', () => ({ isAndroid: () => true }));

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('reuses a full-height baseline only when rotating back during the same IME session', () => {
  const vv = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', vv);
  const resize = (width: number, height: number) => {
    Object.assign(vv, { width, height });
    vv.dispatchEvent(new Event('resize'));
  };
  ensureKeyboardTracking();
  const field = document.body.appendChild(document.createElement('textarea'));
  field.focus();
  resize(390, 500);
  expect(getKeyboardHeight()).toBe(344);
  resize(844, 230);
  expect(getKeyboardInset()).toBe(0);
  resize(390, 500);
  expect(getKeyboardHeight()).toBe(344);
  expect(getKeyboardInset()).toBe(0);
  resize(390, 844);
  expect(getKeyboardHeight()).toBe(0);
  field.blur();
  resize(844, 390);
  resize(390, 500);
  expect(getKeyboardHeight()).toBe(0);
});

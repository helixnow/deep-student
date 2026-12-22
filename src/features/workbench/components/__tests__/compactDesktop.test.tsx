import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useWindowStore, resetWindowStoreForTests } from '../../core/windowStore';
import { makeWin } from '../../core/__tests__/testUtils';
import { CompactWindowStrip } from '../CompactWindowStrip';
import { SnapPreview } from '../SnapPreview';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeEach(() => resetWindowStoreForTests({ w: 1440, h: 794 }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('compact workbench and drop feedback', () => {
  it('preserves order, hides minimized windows and switches only on request', () => {
    const left = makeWin({ id: 'left', typeId: 'file-preview', createdAt: 1, title: 'Lecture', zIndex: 1 });
    const hidden = makeWin({ id: 'hidden', minimized: true, createdAt: 2, title: 'Hidden', zIndex: 2 });
    const right = makeWin({ id: 'right', typeId: 'notes', createdAt: 3, title: 'Notes', zIndex: 3 });
    useWindowStore.setState({ windows: { right, left, hidden }, focusStack: ['left', 'right'] });
    render(<CompactWindowStrip />);
    expect(screen.getAllByRole('button').map((el) => el.textContent)).toEqual(['Lecture', 'Notes']);
    expect(screen.getByRole('button', { name: 'Notes' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Lecture' }));
    expect(useWindowStore.getState().focusStack).toEqual(['right', 'left']);
    expect(screen.getAllByRole('button').map((el) => el.textContent)).toEqual(['Lecture', 'Notes']);
    expect(screen.getByRole('button', { name: 'Lecture' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('reveals the fourth tab on width changes without trapping a manual horizontal scroll', () => {
    let notify = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { notify = callback; }
      observe() {}
      disconnect = disconnect;
    });
    const windows = Object.fromEntries(['one', 'two', 'three', 'four'].map((id, i) =>
      [id, makeWin({ id, title: id, createdAt: i + 1, zIndex: i + 1 })]));
    useWindowStore.setState({ windows, focusStack: Object.keys(windows) });
    const { unmount } = render(<CompactWindowStrip />);
    const group = screen.getByRole('group');
    const fourth = screen.getByRole('button', { name: 'four' });
    let width = 767;
    Object.defineProperty(group, 'clientWidth', { get: () => width });
    Object.defineProperties(fourth, { offsetLeft: { value: 294 }, offsetWidth: { value: 92 } });
    notify();
    expect(group.scrollLeft).toBe(0);
    width = 320;
    notify();
    expect(group.scrollLeft).toBe(66);
    group.scrollLeft = 0;
    notify();
    expect(group.scrollLeft).toBe(0);
    width = 318;
    notify();
    expect(group.scrollLeft).toBe(68);
    unmount();
    expect(disconnect).toHaveBeenCalled();
  });

  it('previews the geometry after the visible Dock auto-hides', async () => {
    render(<SnapPreview zone="right" margin={8} releasedDockHeight={74} desktopOffset={{ x: 0, y: 32 }} />);
    const preview = await screen.findByTestId('wb-snap-preview');
    expect(preview).toHaveStyle({ width: '708px', height: '852px' });
    expect(preview.style.transform).toContain('724px, 40px');
    expect(preview).toHaveTextContent('tile.zone.right');
  });

  it('does not add a second clearance when the Dock is already hidden', async () => {
    render(<SnapPreview zone="top-maximize" />);
    const preview = await screen.findByTestId('wb-snap-preview');
    expect(preview).toHaveStyle({ width: '1440px', height: '794px' });
    expect(preview).toHaveTextContent('tile.fill');
  });
});

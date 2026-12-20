import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { FinderFileItem } from '../FinderFileItem';

it('wraps names as one string and only separates an oversized suffix while space is constrained', () => {
  let notify: ResizeObserverCallback;
  const stop = vi.fn();
  const observe = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { notify = callback; }
    observe = observe;
    unobserve = stop;
  });
  try {
    const name = '26,219 B · Workshop.pdf';
    const wide = 'Lecture Workbook, conditional probability_v2026.markdown';
    const { container, unmount } = render(
      <>
        {[name, wide].map(value => (
          <FinderFileItem key={value} item={{ id: value, sourceId: value, type: 'file', name: value, path: '/doc', createdAt: 1, updatedAt: 1 }}
            viewMode="grid" isSelected={false} onSelect={vi.fn()} onOpen={vi.fn()} />
        ))}
      </>,
    );
    const caption = screen.getByText('shop.pdf').parentElement!;
    expect(caption.textContent).toBe(name);
    expect(caption).not.toHaveClass('!flex');
    expect(caption.parentElement?.parentElement).toHaveClass('shrink-0');
    const probe = container.querySelector<HTMLElement>('[data-tail="_v2026.markdown"]')!;
    probe.style.lineHeight = '16px';
    const resize = (width: number, height: number) => {
      Object.defineProperty(probe, 'clientWidth', { configurable: true, value: width });
      Object.defineProperty(probe, 'scrollWidth', { configurable: true, value: Math.max(width, 126) });
      act(() => notify([{ target: probe, contentRect: { height } } as ResizeObserverEntry], {} as ResizeObserver));
    };
    resize(100, 48);
    expect(screen.getByText('_v2026')).toBeVisible();
    expect(screen.getByText('.markdown')).toBeVisible();
    resize(140, 48);
    expect(screen.getByText('_v2026.markdown').previousElementSibling).toHaveClass('truncate');
    resize(220, 32);
    expect(screen.getByText('_v2026.markdown').previousElementSibling).not.toHaveClass('truncate');
    expect(screen.getByText('_v2026.markdown').parentElement).toHaveAttribute('title', wide);
    expect(observe).toHaveBeenCalledTimes(2);
    unmount();
    expect(stop).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

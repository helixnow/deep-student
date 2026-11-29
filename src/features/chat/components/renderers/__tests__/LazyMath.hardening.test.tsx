import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const renderToStringMock = vi.fn();
const ensureKatexStylesMock = vi.fn();
const scheduleKatexIdlePrefetchMock = vi.fn();

vi.mock('@/utils/lazyStyles', () => ({
  ensureKatexStyles: () => ensureKatexStylesMock(),
}));

vi.mock('../lazyKatex', () => ({
  getLoadedKatex: () => ({ renderToString: renderToStringMock }),
  ensureKatexLoaded: () => Promise.resolve({ renderToString: renderToStringMock }),
  scheduleKatexIdlePrefetch: () => scheduleKatexIdlePrefetchMock(),
}));

import { MarkdownRenderer } from '../MarkdownRenderer';

describe('LazyMath hardening (error cache, >600 LRU eviction, StrictMode purity)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('caches KaTeX render errors as katex-error without infinite re-entry', () => {
    renderToStringMock.mockImplementation((latex: string) => {
      if (latex.includes('broken_hardener_expr')) {
        throw new Error('KaTeX parse error');
      }
      return `<span class="katex">${latex}</span>`;
    });

    const { container, rerender } = render(
      <MarkdownRenderer content="Broken: $\\broken_hardener_expr$" />,
    );

    expect(container.querySelector('.katex-error')).not.toBeNull();
    expect(container.querySelector('.katex-loading')).toBeNull();
    const callsAfterFirstRender = renderToStringMock.mock.calls.length;
    expect(callsAfterFirstRender).toBe(1);

    // Re-rendering with same failing formula must hit error cache without re-invoking KaTeX
    rerender(<MarkdownRenderer content="Broken: $\\broken_hardener_expr$" className="updated" />);
    expect(container.querySelector('.katex-error')).not.toBeNull();
    expect(renderToStringMock.mock.calls.length).toBe(1);
  });

  it('keeps hydrated formulas rendered even after >600 formulas trigger LRU cache eviction', async () => {
    renderToStringMock.mockImplementation((latex: string) => `<span class="katex">${latex}</span>`);

    const first = render(<MarkdownRenderer content="First: $a_{evict_probe} + b$" />);
    expect(first.container.querySelector('.katex')).not.toBeNull();

    // Populate >600 distinct cache entries to trigger eviction of earlier keys
    const manyFormulas = Array.from({ length: 620 }, (_, i) => `$x_{evict_${i}}$`).join(' ');
    const bulk = render(<MarkdownRenderer content={manyFormulas} />);
    await act(async () => {
      for (let i = 0; i < 80; i += 1) {
        await new Promise((r) => setTimeout(r, 0));
      }
    });

    // Re-render the first component: must still display rendered KaTeX, never revert to katex-loading
    first.rerender(<MarkdownRenderer content="First: $a_{evict_probe} + b$" className="after-evict" />);
    expect(first.container.querySelector('.katex')).not.toBeNull();
    expect(first.container.querySelector('.katex-loading')).toBeNull();
    bulk.unmount();
  });

  it('renders cleanly inside React.StrictMode without double-burning render-phase state', () => {
    renderToStringMock.mockImplementation((latex: string) => `<span class="katex">${latex}</span>`);

    const { container } = render(
      <React.StrictMode>
        <MarkdownRenderer content="StrictMode: $E_{strict_mode_1} = mc^2$" />
      </React.StrictMode>,
    );

    expect(container.querySelector('.katex')).not.toBeNull();
    expect(renderToStringMock).toHaveBeenCalledTimes(1);
  });
});

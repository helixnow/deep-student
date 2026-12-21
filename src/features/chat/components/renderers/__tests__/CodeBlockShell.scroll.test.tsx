import React from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CodeBlockShell } from '../../ui/CodeBlockShell';

it('tracks the vertical viewport even when code starts streaming before the pane overflows', async () => {
  const { container, getByTestId } = render(
    <div data-slot="scroll-area">
      <div data-testid="viewport" style={{ overflowY: 'auto' }}>
        <div style={{ overflowX: 'auto', overflowY: 'hidden' }}>
          <CodeBlockShell header={<button>Copy</button>} stickyHeader>code</CodeBlockShell>
        </div>
      </div>
    </div>,
  );
  const viewport = getByTestId('viewport');
  const wrapper = container.querySelector<HTMLElement>('.code-block-wrapper')!;
  const sticky = container.querySelector<HTMLElement>('.code-block-sticky-header')!;
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 30, 360, 600));
  vi.spyOn(sticky, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 30, 360, 36));
  const measure = vi.spyOn(wrapper, 'getBoundingClientRect');
  Object.defineProperty(viewport, 'scrollHeight', { value: 2400 });
  viewport.scrollTop = 600;
  for (const [height, phase] of [[900, 'pinned'], [175, 'exiting'], [140, 'resting']] as const) {
    measure.mockReturnValue(new DOMRect(0, -100, 360, height));
    await act(async () => {
      fireEvent.scroll(viewport);
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(sticky.dataset.stickyPhase).toBe(phase);
    expect(viewport.scrollTop).toBe(600);
  }
});

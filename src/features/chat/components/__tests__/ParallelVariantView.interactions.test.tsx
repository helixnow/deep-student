import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { createStore, type StoreApi } from 'zustand';
import { expect, it, vi } from 'vitest';
import type { ChatStore } from '../../core/types/store';
import { ParallelVariantView } from '../Variant/ParallelVariantView';

vi.mock('../BlockRenderer', () => ({
  BlockRendererWithStore: () => (
    <div>
      <details><summary><span>Tool input</span></summary>Arguments</details>
      <p>Answer body</p>
    </div>
  ),
}));
vi.mock('../ActivityTimeline', () => ({ isTimelineBlockType: () => false }));
vi.mock('../panels', () => ({ hasSourcesInBlocks: () => false }));
vi.mock('../../hooks/useAvailableModels', () => ({ getCachedModels: () => [] }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));

it('opens native details inside an inactive answer without switching models', () => {
  const store = createStore(() => ({
    blocks: new Map([['block', { id: 'block', type: 'content' }]]),
  })) as unknown as StoreApi<ChatStore>;
  const onSwitch = vi.fn();
  render(
    <ParallelVariantView
      store={store}
      messageId="message"
      variants={[
        { id: 'left', modelId: 'first', createdAt: 1, status: 'success', blockIds: [] },
        { id: 'right', modelId: 'second', createdAt: 2, status: 'success', blockIds: ['block'] },
      ]}
      activeVariantId="left"
      onSwitchVariant={onSwitch}
    />
  );

  const label = screen.getByText('Tool input');
  fireEvent.click(label);
  expect(label.closest('details')).toHaveAttribute('open');
  expect(onSwitch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Answer body'));
  expect(onSwitch).toHaveBeenCalledWith('right');
});

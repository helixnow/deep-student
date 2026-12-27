import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { createStore, type StoreApi } from 'zustand';
import { expect, it, vi } from 'vitest';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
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

it('groups narrow message actions and requires a fresh delete confirmation after closing the menu', async () => {
  const store = createStore(() => ({ blocks: new Map() })) as unknown as StoreApi<ChatStore>;
  const remove = vi.fn(async () => {});
  const branch = vi.fn(async () => {});
  render(
    <ContainerSizeProvider width={320}>
      <ParallelVariantView
        store={store}
        messageId="test"
        variants={[
          { id: 'left', modelId: 'first', createdAt: 1, status: 'success', blockIds: [] },
          { id: 'right', modelId: 'second', createdAt: 2, status: 'success', blockIds: [] },
        ]}
        onDeleteMessage={remove}
        onBranchSession={branch}
      />
    </ContainerSizeProvider>
  );
  const trigger = screen.getByRole('button', { name: '更多' });
  expect(screen.queryByRole('button', { name: '从此处分支' })).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('menuitem', { name: '从此处分支' }));
  expect(branch).toHaveBeenCalledOnce();
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除整个消息' }));
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByRole('menuitem', { name: '确认删除' })).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除整个消息' }));
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('menuitem', { name: '确认删除' }));
  expect(remove).toHaveBeenCalledOnce();
});

it('opens native details inside an inactive answer without switching models', () => {
  const store = createStore(() => ({
    blocks: new Map([['block', { id: 'block', messageId: 'message', type: 'content', status: 'success', content: 'Answer body' }]]),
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

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MindMapActiveContext } from '../../MindMapActiveContext';
import { MindMapResourcePicker } from '../mindmap/MindMapResourcePicker';

vi.mock('@/dstu/api', () => ({ list: vi.fn(async () => ({ ok: true, value: [] })) }));
vi.mock('@/features/mindmap/store', () => ({ useMindMapStore: () => 'map-a' }));
vi.mock('@/features/mindmap/hooks/useCoarsePointer', () => ({ useMobileScreen: () => false }));
vi.mock('@/features/learning-hub/icons', () => ({ getResourceIcon: () => () => null }));

it('releases the portal and keyboard when its kept-alive map becomes inactive', async () => {
  const close = vi.fn();
  const view = (isActive: boolean) => (
    <MindMapActiveContext.Provider value={{ isActive, resourceId: 'map-a' }}>
      <button type="button">另一标签</button>
      <MindMapResourcePicker isOpen nodeId="root" onSelect={vi.fn()} onClose={close} />
    </MindMapActiveContext.Provider>
  );
  const { rerender } = render(view(true));
  expect(await screen.findByRole('searchbox')).toBeTruthy();
  rerender(view(false));
  expect(screen.queryByRole('dialog')).toBeNull();
  const outside = screen.getByRole('button', { name: '另一标签' });
  outside.focus();
  expect(fireEvent.keyDown(outside, { key: 'Tab' })).toBe(true);
  expect(fireEvent.keyDown(outside, { key: 'Escape' })).toBe(true);
  expect(document.activeElement).toBe(outside);
  expect(close).not.toHaveBeenCalled();
  rerender(view(true));
  fireEvent.keyDown(await screen.findByRole('searchbox'), { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
});

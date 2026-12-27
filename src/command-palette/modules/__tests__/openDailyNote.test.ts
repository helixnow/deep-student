import { expect, it, vi } from 'vitest';
import type { DependencyResolver } from '../../registry/types';
import { notesCommands } from '../notes.commands';

const request = vi.hoisted(() => ({
  read: vi.fn(async () => ({ node: { id: 'today', name: 'Today' } })),
  load: vi.fn(),
  open: vi.fn(),
}));
vi.mock('@/shared/notes', () => ({ openOrCreateDailyNoteWithMeta: request.read }));
vi.mock('../../hooks/useResourceSearch', () => {
  request.load();
  return { openFileFromPalette: request.open };
});

it('loads resource search only for an unclaimed, current daily note request', async () => {
  const daily = notesCommands.find(command => command.id === 'notes.open-daily')!;
  const controller = new AbortController();
  const deps = {
    getCurrentView: () => 'learning-hub',
    signal: controller.signal,
  } as DependencyResolver;
  expect(request.load).not.toHaveBeenCalled();

  const pending = daily.execute(deps);
  controller.abort();
  await pending;
  expect(request.read).toHaveBeenCalledOnce();
  expect(request.load).not.toHaveBeenCalled();
  expect(request.open).not.toHaveBeenCalled();

  const current = { ...deps, signal: new AbortController().signal };
  await daily.execute(current);
  expect(request.load).toHaveBeenCalledOnce();
  expect(request.open).toHaveBeenCalledWith(current, { id: 'today', name: 'Today' });
});

import { afterEach, expect, it } from 'vitest';
import { createSessionWithConn, freezeMemoryKernelSnapshotWithConn,
  getMemoryKernelSnapshotWithConn } from '../../chat/api.ts';
import { createNote } from '../repository/vfs.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';

let current: MemoryHost | undefined;
afterEach(async () => { await current?.dispose(); current = undefined; });

async function fixture() {
  const h = current = await setupMemoryHost();
  const svc = h.host.ctx.memory as unknown as MemoryServiceImpl;
  const provider = h.host.ctx.memoryProvider;
  const chat = h.storage.database('chat_v2');
  const request = { sessionId: 'frozen-pref', memoryEnabled: true };
  createSessionWithConn(chat, { id: request.sessionId, mode: 'chat', titleLocked: false, persistStatus: 'active',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
  const store = {
    load: () => getMemoryKernelSnapshotWithConn(chat, request.sessionId),
    freeze: (s: Parameters<typeof freezeMemoryKernelSnapshotWithConn>[2]) =>
      freezeMemoryKernelSnapshotWithConn(chat, request.sessionId, s),
  };
  const prompt = () => provider.buildSessionPrompt(request, store);
  return { svc, h, provider, request, store, prompt };
}

const original = '我偏好用图表复习。';
const corrected = '我偏好用音频复习。';

it.each(['delete', 'archive', 'revise'])('refreshes a real persisted kernel after %s and excludes old category summaries', async change => {
  const { svc, h, prompt, store } = await fixture();
  const note = svc.write('学习习惯', '学习偏好', original, 'create');
  expect(prompt().kernel).toContain(original);
  expect(store.load()?.generation).toBe(1);
  createNote(h.deps, h.db, { title: '__cat_学习偏好__', content: original,
    tags: ['_system', '_member:' + note.noteId] }, svc.getOrCreateRootFolder());
  if (change === 'delete') await svc.delete(note.noteId);
  if (change === 'archive') h.db.run("UPDATE notes SET tags='[\"_archived\"]' WHERE id = ?1", [note.noteId]);
  if (change === 'revise') svc.updateById(note.noteId, null, corrected);
  const next = prompt();
  expect(JSON.stringify(next)).not.toContain(original);
  expect(store.load()?.generation).toBe(2);
  if (change === 'revise') expect(next.kernel).toContain(corrected);
  expect(prompt()).toEqual(next);
  expect(store.load()?.generation).toBe(2);
});

it('keeps a byte-identical prefix across unrelated changes and usage counters', async () => {
  const { svc, prompt, store } = await fixture();
  const note = svc.write('学习习惯', '学习偏好', original, 'create');
  const before = prompt();
  expect(before.kernel).toContain(original);
  svc.recordInjectionPresence([note.noteId]);
  svc.write('学习习惯', '另一条', '我偏好字幕', 'create');
  expect(prompt()).toEqual(before);
  expect(store.load()?.generation).toBe(1);
});

it('refuses a wrong cached body under otherwise matching source ids and versions', async () => {
  const { svc, prompt, provider, request, store } = await fixture();
  svc.write('学习习惯', '学习偏好', original, 'create');
  const initial = prompt();
  const forged = { ...store.load()!, renderedKernel: '错绑的内容' };
  const actual = provider.buildSessionPrompt(request, { ...store, load: () => forged });
  expect(actual.kernel).toBe(initial.kernel);
  expect(store.load()?.generation).toBe(2);
});

it('does not replay a removed rule as a prefix or quote it in the live delta', async () => {
  const { svc, provider, prompt } = await fixture();
  const instruction = '每次回答前先列出两条提示。';
  provider.mutateFromUser({ kind: 'upsert_rule', input: { instruction, scope: 'global', pinned: true } });
  expect(prompt().kernel).toContain(instruction);
  provider.mutateFromUser({ kind: 'remove_rule', idOrInstruction: svc.loadHardRules().rules[0]!.id });
  expect(JSON.stringify(prompt())).not.toContain(instruction);
});

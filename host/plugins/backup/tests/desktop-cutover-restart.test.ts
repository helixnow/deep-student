import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { TestHost } from '../../../kernel/testing.ts';
import { databasePath } from '../src/paths.ts';
import { restoreActivationMarkerPath } from '../src/restore-commands.ts';
import { fullBackup, stageRestore, withDesktop } from './desktop-recovery.ts';

function desktopRoot() {
  const root = mkdtempSync(join(tmpdir(), 'desktop-restore-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function createLesson(host: TestHost) {
  const { id } = await host.invoke<{ id: string }>('notes_create', {
    note: { title: 'Optics', content_md: 'Original lesson', tags: [] },
  });
  return id;
}

async function readLesson(host: TestHost, id: string) {
  return (await host.invoke<{ content_md: string }>('notes_get', { id })).content_md;
}

async function pendingRestore(signal: AbortSignal) {
  const root = desktopRoot();
  return withDesktop(root, async host => {
    const original = await host.ctx.paths.deviceId();
    const id = await createLesson(host);
    const backupId = await fullBackup(host, signal);
    await host.invoke('notes_update', { note: { id, content_md: 'Local draft' } });
    const active = host.ctx.dataSpace.activeDir();
    const target = host.ctx.dataSpace.inactiveDir();
    const restored = await stageRestore(host, signal, backupId);
    expect(restored.stats).toMatchObject({ pre_restore_restorable: true });
    return { root, id, original, active, target, backupId };
  });
}

it.for(['missing', 'empty', 'other revision'] as const)(
  'does not activate a changed VFS or create an empty VFS on restart (%s)',
  { timeout: 120_000 },
  async (fault, { signal }) => {
    const { root, id, active, target, original, backupId } = await pendingRestore(signal);
    const file = databasePath(target, 'vfs');
    const saved = join(root, 'held-vfs.db');
    renameSync(file, saved);
    if (fault === 'empty') writeFileSync(file, '');
    // The old slot has an intact, current-schema database with the same note ID and a different body.
    if (fault === 'other revision') copyFileSync(databasePath(active, 'vfs'), file);
    await withDesktop(root, async host => {
      const status = await host.invoke<{ recovery_required: boolean }>('get_startup_recovery_status');
      const pending = host.ctx.dataSpace.restoreCutoverPending();
      expect({
        recovery: status.recovery_required,
        exists: existsSync(file),
        selected: pending?.backup_id === backupId,
        committed: pending?.activation_committed,
        originalDevice: await host.ctx.paths.deviceId() === original,
        originalSlot: host.ctx.dataSpace.activeDir() === active,
        content: status.recovery_required ? null : await readLesson(host, id).catch(error => error.error_type),
      }).toEqual({
        recovery: true, exists: fault !== 'missing', selected: true, committed: false,
        originalDevice: true, originalSlot: true, content: null,
      });
    });
    renameSync(saved, file);
    await withDesktop(root, async host => {
      expect(host.ctx.dataSpace.activeDir()).toBe(target);
      expect(host.ctx.dataSpace.restoreCutoverPending()).toBeNull();
      expect(await host.ctx.paths.deviceId()).not.toBe(original);
      expect(await readLesson(host, id)).toBe('Original lesson');
      await host.invoke('notes_update', { note: { id, content_md: 'Resumed lesson' } });
    });
    await withDesktop(root, async host => {
      expect(await readLesson(host, id)).toBe('Resumed lesson');
    });
  },
);

it('finishes cleanup exactly once after losing the response to the durable activation commit', async ({ signal }) => {
  const { root, id, target, original, backupId } = await pendingRestore(signal);
  const marker = restoreActivationMarkerPath(target);
  const rotated = await withDesktop(root, async (host, sink) => {
    expect(sink.migration).toContainEqual(expect.objectContaining({ restore_activation_failed: true }));
    expect(host.ctx.dataSpace.restoreCutoverPending()).toMatchObject({ backup_id: backupId, activation_committed: true });
    expect(() => host.ctx.storage.database('vfs')).toThrow('maintenance');
    const next = await host.ctx.paths.deviceId();
    expect(next).not.toBe(original);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ old_device_id: original, new_device_id: next });
    return next;
  }, { beforeFinalizers: async host => {
    const space = host.ctx.dataSpace;
    const commit = space.markRestoreActivationCommitted.bind(space);
    vi.spyOn(space, 'markRestoreActivationCommitted').mockImplementationOnce((...args) => {
      commit(...args);
      throw new Error('lost activation response');
    });
  } });
  for (const launch of [1, 2]) {
    await withDesktop(root, async host => {
      expect(host.ctx.dataSpace.activeDir()).toBe(target);
      expect(await host.ctx.paths.deviceId()).toBe(rotated);
      expect(host.ctx.syncSupport.state.deviceRotationsForNew(rotated)).toEqual([[original, 'backup_restore_activation']]);
      expect(host.ctx.dataSpace.restoreCutoverPending()).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(await host.invoke('notes_get', { id })).toMatchObject({ content_md: launch === 1 ? 'Original lesson' : 'Continued' });
      if (launch === 1) await host.invoke('notes_update', { note: { id, content_md: 'Continued' } });
    });
  }
}, 120_000);

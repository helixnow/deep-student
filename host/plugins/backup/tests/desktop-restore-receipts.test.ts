import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { uploadReceiptScope } from '../../../platform/storage/upload-receipts.ts';
import { desktopJob, fullBackup, stageRestore, withDesktop } from './desktop-recovery.ts';

const oldWriter = uploadReceiptScope('previous-device');
const object = 'synthetic-upload';

function desktopRoot() {
  const root = mkdtempSync(join(tmpdir(), 'desktop-receipts-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

it.for([true, false])('protects both slots with a receipt from a prior device (without sync: %s)', { timeout: 120_000 }, async (withoutSync, { signal }) => {
  const root = desktopRoot();
  const { backupId, id } = await withDesktop(root, async host => {
    const backupId = await fullBackup(host, signal);
    const { id } = await host.invoke<{ id: string }>('notes_create', {
      note: { title: 'Optics', content_md: 'Draft after backup', tags: [] },
    });
    host.ctx.syncSupport.state.markLegacyProcessed(oldWriter, object);
    return { backupId, id };
  });

  await withDesktop(root, async host => {
    expect(host.ctx.get('sync') === undefined).toBe(withoutSync);
    const sentinel = join(host.ctx.dataSpace.inactiveDir(), 'prior.txt');
    writeFileSync(sentinel, 'previous slot');
    const clear = vi.spyOn(host.ctx.dataSpace, 'clearSlotForRestore');
    const lookup = vi.spyOn(host.ctx.paths, 'deviceId');
    const job = await desktopJob(host, signal, 'data_governance_restore_backup', { backupId });
    expect(job.status).toBe('failed');
    expect(job.message).toContain('E_SYNC_UPLOAD_UNCONFIRMED');
    expect(lookup).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(readFileSync(sentinel, 'utf8')).toBe('previous slot');
    expect(host.ctx.dataSpace.restoreCutoverPending()).toBeNull();
  }, { withoutSync });

  await withDesktop(root, async host => {
    expect(host.ctx.syncSupport.state.isLegacyProcessed(oldWriter, object)).toBe(true);
    expect(await host.invoke('notes_get', { id })).toMatchObject({ content_md: 'Draft after backup' });
    await host.invoke('notes_update', { note: { id, content_md: 'Continued offline' } });
  });
});

it('rechecks a receipt written after staging starts but before cutover', async ({ signal }) => {
  await withDesktop(desktopRoot(), async host => {
    const backupId = await fullBackup(host, signal);
    const space = host.ctx.dataSpace;
    const clear = space.clearSlotForRestore.bind(space);
    vi.spyOn(space, 'clearSlotForRestore').mockImplementationOnce(slot => {
      host.ctx.syncSupport.state.markLegacyProcessed(oldWriter, object);
      return clear(slot);
    });
    const job = await desktopJob(host, signal, 'data_governance_restore_backup', { backupId });
    expect(job.status).toBe('failed');
    expect(job.message).toContain('E_SYNC_UPLOAD_UNCONFIRMED');
    expect(space.restoreCutoverPending()).toBeNull();
    expect(host.ctx.syncSupport.state.isLegacyProcessed(oldWriter, object)).toBe(true);
    expect(await host.invoke('data_governance_get_maintenance_status')).toMatchObject({ is_in_maintenance_mode: false });
  });
}, 120_000);

it('keeps a late receipt and does not rotate the device during activation', async ({ signal }) => {
  const root = desktopRoot();
  const original = await withDesktop(root, async host => {
    const id = await host.ctx.paths.deviceId();
    const backupId = await fullBackup(host, signal);
    await stageRestore(host, signal, backupId);
    host.ctx.syncSupport.state.markLegacyProcessed(oldWriter, object);
    return id;
  });
  await withDesktop(root, async (host, events) => {
    expect(events.migration).toContainEqual(expect.objectContaining({
      restore_activation_failed: true, error: expect.stringContaining('E_SYNC_UPLOAD_UNCONFIRMED'),
    }));
    expect(host.ctx.dataSpace.restoreCutoverPending()).toMatchObject({ activation_committed: false });
    expect(await host.ctx.paths.deviceId()).toBe(original);
    expect(host.ctx.syncSupport.state.isLegacyProcessed(oldWriter, object)).toBe(true);
  });
}, 120_000);

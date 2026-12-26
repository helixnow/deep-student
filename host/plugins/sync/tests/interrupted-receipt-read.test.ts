import './local-runtime-fixture.ts';
import { expect, it } from 'vitest';
import {
  MemoryStorage, onDevice, syncDevice, useDeviceFixtures as registerDeviceFixtures,
} from './pending-convergence.support.ts';
import {
  expectSettled, interrupt, manifest, pending, plain, progress, receipts, seed,
} from './uploadReceiptRecovery.fixture.ts';

const { initDevice } = registerDeviceFixtures();

it('retains a lost PUT receipt through offline and cancelled readbacks until a verified pull', async () => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('writer', cloud);
  const reader = await initDevice('reader', cloud);
  await seed(writer, 1);
  const original = await interrupt(writer, plain, 1n, true);
  await onDevice(reader, async ({ host }) => {
    expect((await syncDevice(host, 'download')).changes_downloaded).toBe(1);
  });
  expect(manifest(reader)?.cursors.writer).toBe(1);
  const mark = cloud.putLog.length;
  const get = cloud.get.bind(cloud);

  for (const reason of ['offline', 'cancelled']) {
    await onDevice(writer, async ({ host, storage }) => {
      cloud.get = async key => {
        if (key !== original.key) return get(key);
        if (reason === 'offline') throw new Error('offline');
        await host.invoke('data_governance_cancel_sync');
        throw new Error('read interrupted');
      };
      try {
        await expect(host.invoke(progress, { direction: 'download' }))
          .rejects.toContain(reason === 'offline' ? 'offline' : '同步已取消');
      } finally { cloud.get = get; }
      expect(writer.audits.at(-1)?.outcome.kind).toBe(reason === 'offline' ? 'failed' : 'cancelled');
      expect(pending(storage)).toEqual([1, 0]);
      expect(receipts(storage, writer)).toEqual([original.receipt]);
      await expect(host.ctx.sync.assertNoUnconfirmedUpload()).rejects.toThrow('E_SYNC_UPLOAD_UNCONFIRMED');
    });
    expect(manifest(writer)).toBeNull();
  }

  await onDevice(writer, async ({ host, storage }) => {
    expect(await syncDevice(host, 'download')).toMatchObject({ changes_uploaded: 0, changes_downloaded: 0 });
    expect(pending(storage)).toEqual([0, 0]);
    expect(receipts(storage, writer)).toEqual([]);
    await expect(host.ctx.sync.assertNoUnconfirmedUpload()).resolves.toBeUndefined();
  });
  // A pull with no cursor advancement leaves manifest publication to the next upload.
  await onDevice(writer, async ({ host }) => {
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
  });
  await expectSettled(writer, 1);
  expect(cloud.putLog.slice(mark)).not.toContain(original.key);
  expect(cloud.bytes(original.key)).toEqual(original.bytes);
}, 60_000);

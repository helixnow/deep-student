import './local-runtime-fixture.ts';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { PathsService } from '../../../platform/paths/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { getRecordData } from '../repository/record-data.ts';
import { exportSyncData, importSyncData, readSyncImportData } from '../src/transfer-commands.ts';

const time = (fraction: string) => `2025-10-01T00:00:00.${fraction}Z`;

async function legacyPeer(device: string, writerColumn = false) {
  const host = await createTestHost();
  const dir = host.app.dataDir;
  const paths = { deviceId: async () => device } as PathsService;
  const open = () => createStorageService({ baseDir: dir, dataLocalDir: dir });
  let storage = open();
  onTestFinished(async () => { storage.dispose(); await host.dispose(); });
  storage.database('chat_v2').exec(`
    CREATE TABLE chat_v2_messages(id TEXT PRIMARY KEY, active_variant_id TEXT, updated_at TEXT
      ${writerColumn ? ', device_id TEXT, future_field TEXT' : ''});
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT, record_id TEXT,
      operation TEXT, changed_at TEXT DEFAULT '2025-10-01 00:00:00', sync_version INTEGER DEFAULT 0);
    CREATE TRIGGER message_insert AFTER INSERT ON chat_v2_messages BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES('chat_v2_messages',NEW.id,'INSERT');
    END;
    CREATE TRIGGER message_update AFTER UPDATE ON chat_v2_messages BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES('chat_v2_messages',NEW.id,'UPDATE');
    END;
  `);
  return {
    db: () => storage.database('chat_v2'),
    async publish(name: string) {
      const file = join(dir, name + '.json');
      await exportSyncData(storage, paths, file);
      return file;
    },
    async receive(file: string) {
      const result = await importSyncData(storage, paths, file, 'keep_latest');
      storage.dispose();
      storage = open();
      expect(result.success).toBe(true);
      return result;
    },
  };
}

it.each(['original', 'edited'])('keeps the winning legacy writer after reopening an old schema (%s)', async content => {
  const modern = await legacyPeer('relay', true);
  const legacy = await legacyPeer('sender');
  const target = await legacyPeer('receiver');
  modern.db().run("INSERT INTO chat_v2_messages VALUES ('m','original',?1,'a','preserved')", [time('999000007')]);
  const first = await modern.publish('first');
  modern.db().run('UPDATE __change_log SET sync_version=1');
  modern.db().run("UPDATE chat_v2_messages SET active_variant_id='other',updated_at=?1,device_id='z'", [time('999000001')]);
  const other = await modern.publish('other');
  legacy.db().run("INSERT INTO chat_v2_messages VALUES ('m',?1,?2)", [content, time('999000004')]);
  const winner = await legacy.publish('winner');
  expect(readSyncImportData(winner).pending_changes[0]?.data).not.toHaveProperty('device_id');

  await target.receive(first);
  for (const file of [winner, other, first, other, winner]) {
    await target.receive(file);
    const row = getRecordData(target.db(), 'chat_v2_messages', 'm', 'id');
    expect(row).toMatchObject({ active_variant_id: content, updated_at: time('999000004'), future_field: 'preserved' });
    expect(row).not.toHaveProperty('device_id', expect.any(String));
    expect(target.db().pluck('SELECT count(*) FROM __change_log WHERE sync_version=0')).toBe(0);
  }
  expect(readSyncImportData(await target.publish('echo')).pending_changes).toEqual([]);
  target.db().run("UPDATE chat_v2_messages SET active_variant_id='local' WHERE id='m'");
  const forwarded = readSyncImportData(await target.publish('local')).pending_changes[0]!;
  expect(forwarded.data).toMatchObject({ active_variant_id: 'local', future_field: 'preserved' });
  expect(forwarded.data).not.toHaveProperty('device_id', expect.any(String));
});

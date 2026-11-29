import './local-runtime-fixture.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorageService } from '../../../platform/storage/service.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { toRfc3339Opts } from '../../../platform/time/index.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { MemoryStorage } from '../../sync-providers/tests/memory_storage.ts'; // boundary-allow cross-plugin-impl: test harness shares MemoryStorage fake
import { createPayloadCodec } from '../src/payload.ts';
import {
  advanceMonotonicPhysicalMs,
  formatMonotonicTimestampLike,
  Hlc,
} from '../src/hlc.ts';
import { lwwTimestampMillis } from '../src/lww.ts';
import {
  applySingleChange,
  readMaxPersistedHlcFloorMs,
  readPersistedHlcFloorMs,
} from '../repository/apply-record.ts';
import { applyMonotonicHlcFloorToChanges, uploadEnrichedChanges } from '../src/upload-changes.ts';
import type { EngineChange } from '../src/change-payload.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createNotesTestDb() {
  const dir = mkdtempSync(join(tmpdir(), 'pr24-2-trigger-'));
  dirs.push(dir);
  const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
  const db = storage.database('vfs');
  db.exec(`
    CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content_md TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE __change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      sync_version INTEGER NOT NULL DEFAULT 0
    );
    CREATE TRIGGER notes_after_insert AFTER INSERT ON notes BEGIN
      INSERT INTO __change_log(table_name, record_id, operation, changed_at, sync_version)
      VALUES ('notes', NEW.id, 'INSERT', NEW.updated_at, 0);
    END;
    CREATE TRIGGER notes_after_update AFTER UPDATE ON notes BEGIN
      INSERT INTO __change_log(table_name, record_id, operation, changed_at, sync_version)
      VALUES ('notes', NEW.id, 'UPDATE', NEW.updated_at, 0);
    END;
  `);
  return { db, dispose: () => storage.dispose() };
}

describe('PR-24-2: persisted HLC monotonic clock floor in row-level sync', () => {
  it('slow-clock device (now - 120_000ms) pulls a newer record and edits cleanly without skipStale or __change_log echo', async () => {
    const baseNowMs = Date.now();
    const slowNowMs = baseNowMs - 120_000;
    const remoteTs = toRfc3339Opts(BigInt(baseNowMs) * 1_000_000n, 'Millis', true);
    const slowLocalTs = toRfc3339Opts(BigInt(slowNowMs) * 1_000_000n, 'Millis', true);

    // Device A (normal clock) has note-1 at baseNowMs.
    const dirA = mkdtempSync(join(tmpdir(), 'pr24-2-dev-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'pr24-2-dev-b-'));
    dirs.push(dirA, dirB);

    const storageA = createStorageService({ baseDir: dirA, dataLocalDir: dirA });
    const storageB = createStorageService({ baseDir: dirB, dataLocalDir: dirB });
    const codec = await createPayloadCodec(undefined, null);

    try {
      const dbA = storageA.database('vfs');
      const dbB = storageB.database('vfs');
      for (const db of [dbA, dbB]) {
        db.exec(`
          CREATE TABLE notes (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            content_md TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE __change_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            table_name TEXT NOT NULL,
            record_id TEXT NOT NULL,
            operation TEXT NOT NULL,
            changed_at TEXT NOT NULL,
            sync_version INTEGER NOT NULL DEFAULT 0
          );
        `);
      }

      // Seed Device A with note-1 at real wall clock time `remoteTs`.
      dbA.run(
        'INSERT INTO notes (id, title, content_md, updated_at) VALUES (?1, ?2, ?3, ?4)',
        ['note-1', 'Algebra', 'v1 from Device A', remoteTs],
      );

      // Step 1: Slow-clock Tablet B pulls note-1 from Device A.
      const pulledChange: EngineChange = {
        table_name: 'notes',
        record_id: 'note-1',
        operation: 'Insert',
        changed_at: remoteTs,
        database_name: 'vfs',
        source_device_id: 'device-a',
        source_seq: 1n,
        data: {
          id: 'note-1',
          title: 'Algebra',
          content_md: 'v1 from Device A',
          updated_at: remoteTs,
        },
      };
      const appliedOnB = applySingleChange(dbB, pulledChange, 'id', false, false, { deviceId: 'tablet-b' });
      expect(appliedOnB).toBe(true);

      // Persisted HLC floor on Tablet B advances to baseNowMs WITHOUT writing to __change_log.
      expect(readPersistedHlcFloorMs(dbB)).toBe(baseNowMs);
      expect(readMaxPersistedHlcFloorMs(storageB)).toBe(baseNowMs);
      expect(Number(dbB.pluck('SELECT COUNT(*) FROM __change_log'))).toBe(0);

      // Step 2: Slow-clock Tablet B edits note-1 locally (its clock is 120s behind: slowLocalTs < remoteTs).
      dbB.run(
        'UPDATE notes SET content_md = ?1, updated_at = ?2 WHERE id = ?3',
        ['v2 edited on slow-clock Tablet B', slowLocalTs, 'note-1'],
      );
      const localEditChange: EngineChange = {
        table_name: 'notes',
        record_id: 'note-1',
        operation: 'Update',
        changed_at: slowLocalTs,
        database_name: 'vfs',
        data: {
          id: 'note-1',
          title: 'Algebra',
          content_md: 'v2 edited on slow-clock Tablet B',
          updated_at: slowLocalTs,
        },
      };

      // Step 3: Tablet B uploads its edit via uploadEnrichedChanges while wall clock is still slow (baseNowMs - 120_000).
      const cloud = new MemoryStorage('webdav');
      await cloud.put('data_governance/format.json', Buffer.from(JSON.stringify({
        format_version: 4,
        min_client: 4,
        compatibility_lease: { expires_at: '2999-01-01T00:00:00Z' },
      })));
      await cloud.put('data_governance/instance.json', Buffer.from('{"instance_id":"inst-pr24-2"}'));

      const stateStub = {
        bindInstance: () => undefined,
        nextUploadSeq: () => 1n,
        markPublishedSeq: () => undefined,
      };
      await uploadEnrichedChanges(
        cloud as unknown as CloudStorage,
        [localEditChange],
        {
          deviceId: 'tablet-b',
          codec,
          localStorage: storageB,
          now: () => slowNowMs,
        },
        () => stateStub as never,
        compression,
      );

      // Advancing and persisting the floor during Push must NOT echo any row into __change_log.
      expect(Number(dbB.pluck('SELECT COUNT(*) FROM __change_log'))).toBe(0);
      expect(readMaxPersistedHlcFloorMs(storageB)).toBe(baseNowMs + 1);

      // Inspect the uploaded shard payload: outgoing updated_at must be strictly > remoteTs!
      const shardKey = cloud.keys().find(key => key.endsWith('.json.zst'))!;
      expect(shardKey).toBeTruthy();
      const uploadedPayload = JSON.parse(
        Buffer.from(await compression.zstdDecode(cloud.bytes(shardKey)!)).toString('utf8'),
      ) as { changes: EngineChange[] };
      expect(uploadedPayload.changes).toHaveLength(1);

      const outgoing = uploadedPayload.changes[0]!;
      const outgoingUpdatedAt = (outgoing.data as Record<string, unknown>).updated_at as string;
      const outgoingMs = Number(lwwTimestampMillis(outgoingUpdatedAt));
      expect(outgoingMs).toBeGreaterThan(baseNowMs);
      expect(Number(lwwTimestampMillis(outgoing.changed_at))).toBeGreaterThan(baseNowMs);

      // Step 4: Device A pulls Tablet B's uploaded edit — must win LWW cleanly (no skipStale, no conflict)!
      const appliedOnA = applySingleChange(
        dbA,
        { ...outgoing, source_device_id: 'tablet-b', source_seq: 1n },
        'id',
        false,
        false,
        { deviceId: 'device-a' },
      );
      expect(appliedOnA).toBe(true);
      const finalRowA = dbA.get<{ content_md: string; updated_at: string }>(
        'SELECT content_md, updated_at FROM notes WHERE id = ?1',
        ['note-1'],
      );
      expect(finalRowA?.content_md).toBe('v2 edited on slow-clock Tablet B');
      expect(finalRowA?.updated_at).toBe(outgoingUpdatedAt);
    } finally {
      codec.dispose();
      storageA.dispose();
      storageB.dispose();
    }
  });

  it('keeps consecutive slow-clock edits strictly monotonic and preserves timestamp formats', () => {
    const pulledMs = 1_750_000_000_000;
    const slowWallMs = pulledMs - 120_000;

    expect(advanceMonotonicPhysicalMs(slowWallMs, pulledMs)).toBe(pulledMs + 1);
    expect(advanceMonotonicPhysicalMs(pulledMs + 5_000, pulledMs)).toBe(pulledMs + 5_000);

    const hlcSample = new Hlc(BigInt(slowWallMs), 0).toString();
    const liftedHlc = formatMonotonicTimestampLike(hlcSample, pulledMs + 1);
    expect(Hlc.parse(String(liftedHlc))?.millis).toBe(BigInt(pulledMs + 1));

    const intMsSample = slowWallMs;
    expect(formatMonotonicTimestampLike(intMsSample, pulledMs + 1)).toBe(pulledMs + 1);

    const batch: EngineChange[] = [
      {
        table_name: 'notes',
        record_id: 'n1',
        operation: 'Update',
        changed_at: toRfc3339Opts(BigInt(slowWallMs) * 1_000_000n, 'Millis', true),
        data: { id: 'n1', updated_at: toRfc3339Opts(BigInt(slowWallMs) * 1_000_000n, 'Millis', true) },
      },
      {
        table_name: 'notes',
        record_id: 'n2',
        operation: 'Update',
        changed_at: toRfc3339Opts(BigInt(slowWallMs + 10) * 1_000_000n, 'Millis', true),
        data: { id: 'n2', updated_at: slowWallMs + 10 },
      },
    ];

    const result = applyMonotonicHlcFloorToChanges(batch, pulledMs, slowWallMs);
    expect(result.advanced).toBe(true);
    expect(result.nextFloorMs).toBe(pulledMs + 2);
    const t1 = Number(lwwTimestampMillis((result.changes[0]!.data as Record<string, string>).updated_at!));
    const t2 = (result.changes[1]!.data as Record<string, number>).updated_at!;
    expect(t1).toBe(pulledMs + 1);
    expect(t2).toBe(pulledMs + 2);
  });

  it('persists __sync_hlc_floor without firing __change_log triggers on business tables', () => {
    const { db, dispose } = createNotesTestDb();
    try {
      const nowMs = Date.now();
      const ts = toRfc3339Opts(BigInt(nowMs) * 1_000_000n, 'Millis', true);
      const applied = applySingleChange(db, {
        table_name: 'notes',
        record_id: 'n-echo',
        operation: 'Insert',
        changed_at: ts,
        database_name: 'vfs',
        source_device_id: 'remote-device',
        data: { id: 'n-echo', title: 'T', content_md: 'C', updated_at: ts },
      }, 'id', false, false, { deviceId: 'dev-1' });
      expect(applied).toBe(true);
      expect(readPersistedHlcFloorMs(db)).toBe(nowMs);
      // Only the single INSERT trigger on `notes` fired; `__sync_hlc_floor` never writes to `__change_log`.
      const logTables = db.all<{ table_name: string }>('SELECT table_name FROM __change_log').map(r => r.table_name);
      expect(logTables).toEqual(['notes']);
    } finally {
      dispose();
    }
  });
});

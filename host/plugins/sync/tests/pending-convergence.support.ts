import { afterEach, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { CapabilityAcl } from '../../../kernel/acl.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import notes from '../../notes/index.ts';
import { createReviewTrialPlugin } from '../../review/index.ts';
import anki from '../../anki/index.ts';
import syncSupport from '../../sync-support/index.ts';
import sync from '../index.ts';
import { MemoryStorage } from '../../sync-providers/tests/memory_storage.ts'; // boundary-allow cross-plugin-impl: test harness shares MemoryStorage fake
import { configureNotesRepository } from '../../notes/repository/notes.ts';
import type { SyncAuditRequest } from '../../backup/api.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { previewMissingRecords } from '../src/missing-records.ts';

export { MemoryStorage };

export interface DeviceSpec {
  deviceId: string;
  dir: string;
  cloud: MemoryStorage;
  audits: SyncAuditRequest[];
}

export interface SyncResponse {
  success: boolean;
  changes_uploaded: number;
  changes_downloaded: number;
  conflicts_detected: number;
  skipped_changes?: number;
  error_message?: string | null;
}

export function useDeviceFixtures() {
  const dirs: string[] = [];

  afterEach(() => {
    configureNotesRepository(null);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function initDevice(deviceId: string, cloud: MemoryStorage): Promise<DeviceSpec> {
    const dir = mkdtempSync(join(tmpdir(), `sync-converge-${deviceId}-`));
    dirs.push(dir);
    const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
    try {
      await storage.migrations.runAll();
    } finally {
      storage.dispose();
    }
    return { deviceId, dir, cloud, audits: [] };
  }

  return { initDevice, dirs };
}

export async function onDevice<T>(
  spec: DeviceSpec,
  work: (ctx: {
    host: Awaited<ReturnType<typeof createTestHost>>;
    storage: ReturnType<typeof createStorageService>;
    settings: ReturnType<typeof createSettingsStore>;
  }) => Promise<T>,
  options?: { createStorage?: () => Promise<CloudStorage>; acl?: CapabilityAcl; review?: boolean },
): Promise<T> {
  const storage = createStorageService({ baseDir: spec.dir, dataLocalDir: spec.dir });
  const settings = createSettingsStore({
    db: () => storage.database('mistakes'),
    secureStore: () => null,
    isSensitiveKey: () => false,
  });
  const backupCrypto = createBackupCrypto();
  const cloudConfig = {
    provider: 'webdav',
    root: 'sync',
    webdav: { endpoint: 'https://dav.example.com', username: 'u' },
  };
  const permit = { release: () => undefined };
  let cancelSignal: AbortSignal | null = null;

  const host = await createTestHost({
    app: { dataDir: spec.dir },
    acl: options?.acl,
    provide: {
      storage,
      settings,
      paths: {
        deviceId: async () => spec.deviceId,
        dataSpaceDeviceId: async () => spec.deviceId,
        appDataDir: spec.dir,
        os: { temp: spec.dir, home: spec.dir },
      },
      secrets: {
        backup: backupCrypto,
        openStore: () => ({
          getStagedCloudCredentialsRecord: async () => null,
          getCloudCredentials: async () => null,
          saveCloudCredentials: async () => undefined,
          deleteCloudCredentials: async () => undefined,
        }),
      },
      nativeCompression: compression,
      syncProvider: {
        createStorage: options?.createStorage ?? (async () => spec.cloud as unknown as CloudStorage),
        setStatusHook: () => undefined,
        clearStatusHook: () => undefined,
        setCancelToken: (s: AbortSignal) => { cancelSignal = s; },
        clearCancelToken: () => { cancelSignal = null; },
        isSyncCancelled: () => cancelSignal?.aborted ?? false,
      },
      vfsDatabase: { isInMaintenanceMode: () => false },
      governance: { tryAcquireOperationGuard: () => permit },
      agentWorkspace: {
        enterMaintenanceMode: async () => undefined,
        exitMaintenanceMode: () => undefined,
      },
      backup: {
        hydrateCloudConfig: async () => undefined,
        tryAcquireOperation: () => permit,
        acquireOperation: async () => permit,
        syncCommandPorts: () => ({
          limiter: { tryAcquire: () => permit, acquire: async () => permit },
          loadHydratedCloudConfig: async () => cloudConfig,
          saveSyncAudit: (req: SyncAuditRequest) => { spec.audits.push(req); },
        }),
      },
      ...(!options?.review && { mastery: {
        recomputeAllStatesWithConn: () => 0,
        syncAllLearnerProfiles: () => 0,
      } }),
    },
  });

  try {
    if (options?.review) await host.install(vfsRepos, notes, createReviewTrialPlugin(), syncSupport, sync, anki);
    else await host.install(vfsRepos, notes, syncSupport, sync);
    return await work({ host, storage, settings });
  } finally {
    configureNotesRepository(null);
    await host.dispose();
    storage.dispose();
  }
}

export type DeviceHost = Awaited<ReturnType<typeof createTestHost>>;

export async function syncDevice(host: DeviceHost, direction: string, strategy = 'keep_latest') {
  const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction, strategy });
  expect(result, result.error_message ?? '').toMatchObject({ success: true });
  return result;
}

export const onReviewDevice = <T>(device: DeviceSpec, run: Parameters<typeof onDevice<T>>[1]) => onDevice(device, run, { review: true });

export async function resolveDeviceRecord(host: DeviceHost, databaseName: string, tableName: string, recordId: string, resolution: string) {
  const conflicts = await host.invoke<Array<{ id: number; table_name: string; record_id: string }>>(
    'data_governance_list_record_conflicts', {});
  const ids = conflicts.filter(c => c.table_name === tableName && c.record_id === recordId).map(c => c.id);
  await host.invoke('data_governance_resolve_record_conflict', {
    databaseName, tableName, recordId, resolution, mergedDataJson: null, expectedConflictIds: ids,
  });
}

export function insertTestCard(storage: ReturnType<typeof createStorageService>) {
  const db = storage.database('mistakes');
  db.run(`INSERT INTO document_tasks
    (id, document_id, original_document_name, segment_index, content_segment, status, anki_generation_options_json)
    VALUES ('task','doc','学习计划.md',0,'重点','Completed','{}')`);
  db.run(`INSERT INTO anki_cards (id, task_id, front, back, source_type, source_id)
    VALUES ('card','task','π？','3.14','document','doc')`);
}

export async function enqueueTestCard(storage: ReturnType<typeof createStorageService>, review: Awaited<ReturnType<typeof createTestHost>>) {
  insertTestCard(storage);
  const { states } = await review.invoke<{ states: { id: string }[] }>('fsrs_enqueue_cards', { ankiCardIds: ['card'] });
  return states[0]!.id;
}

export async function rateCard(host: DeviceHost, db: SqlExecutor, card: string, durationMs: number) {
  const cardStateId = db.pluck<string>('SELECT id FROM fsrs_card_states WHERE anki_card_id=?1', [card])
    ?? (await host.invoke<{ states: { id: string }[] }>('fsrs_enqueue_cards', { ankiCardIds: [card] })).states[0]!.id;
  await host.invoke('fsrs_rate', { cardStateId, rating: 3, durationMs, clientOpId: crypto.randomUUID() });
}

export const recoveryConfig = {
  provider: 'webdav', root: 'sync', webdav: { endpoint: 'https://dav.example.com', username: 'u', password: '' },
};
export function previewRecovery(host: DeviceHost) {
  return host.invoke<Awaited<ReturnType<typeof previewMissingRecords>>>(
    'data_governance_preview_missing_records', { cloudConfig: recoveryConfig });
}
export function confirmRecovery(host: DeviceHost, previewId: string | null, cloudConfig = recoveryConfig) {
  return host.invoke<SyncResponse>('data_governance_run_sync_with_progress',
    { direction: 'upload_missing', cloudConfig, previewId });
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
// boundary-allow cross-plugin-impl: install the production sync command in the integration host
import sync from '../../sync/index.ts';
// boundary-allow cross-plugin-impl: reuse the sync host with its real sync-support service
import { createTestHost } from '../../sync/tests/host-fixture.ts';
// boundary-allow cross-plugin-impl: use the desktop provider factory and cancellation hooks
import { createStorage, providerService } from '../../sync-providers/index.ts';
import { spawnFakeFtp } from '../../../testing/__fixtures__/fake-ftp.ts';
// boundary-allow cross-plugin-impl: install the desktop local file port for the provider
import '../../sync-providers/tests/local-fs-fixture.ts';

afterEach(() => { vi.useRealTimers(); });

it.each([
  ['expiry', 'RNFR', false], ['cancel', 'RNFR', false], ['healthy', 'RNFR', false],
  ['expiry', 'RNTO', false], ['cancel', 'RNTO', false],
  ['expiry', 'RNFR', true], ['cancel', 'RNFR', true],
] as const)('FTP first format through the sync command: %s at %s, replaced source %s', async (failure, step, replaced) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const dir = mkdtempSync(join(tmpdir(), 'ftp-lease-command-'));
  const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
  for (const name of ['vfs', 'llm_usage', 'chat_v2', 'mistakes'] as const) {
    const file = storage.pathOf(name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  const permit = { release: vi.fn() };
  const ports = { limiter: { tryAcquire: () => permit }, saveSyncAudit: vi.fn() };
  const settings = { get: () => null, set: vi.fn(), save: vi.fn(), listByPrefix: () => [] };
  const host = await createTestHost({ plugins: [sync], provide: {
    backup: { hydrateCloudConfig: async () => undefined, syncCommandPorts: () => ports },
    agentWorkspace: { enterMaintenanceMode: async () => undefined, exitMaintenanceMode: () => undefined },
    settings, paths: { deviceId: async () => 'device', appDataDir: dir },
    storage, syncProvider: providerService,
  } });
  const key = 'data_governance/format.json';
  const path = '/deep-student-sync/' + key;
  const peer = JSON.stringify({ format_version: 4, min_client: 4 });
  let injected = 0;
  let selected = '';
  let sent = '';
  let cancelled: Promise<unknown> | undefined;
  const ftp = await spawnFakeFtp({
    intercept(command, server) {
      if (step === 'RNTO' ? command === 'RNTO format.json' : /^RNFR format\.json\.tmp-/.test(command)) {
        injected++;
        if (step === 'RNFR') {
          selected = '/deep-student-sync/data_governance/' + command.slice(5);
          sent = server.files.get(selected)?.toString() ?? '';
          if (replaced) server.addFile(selected, 'new owner');
        }
        if (failure === 'expiry') vi.setSystemTime(Date.now() + 601_000);
        if (failure === 'cancel') cancelled = host.invoke('data_governance_cancel_sync', {});
        if (failure !== 'healthy') server.addFile(path, peer);
      }
      return null;
    },
  });
  const cloudConfig = { provider: 'ftp' as const, ftp: { host: ftp.host, port: ftp.port, username: 'user', password: 'pass', useTls: false } };
  try {
    const result = await host.invoke('data_governance_run_sync_with_progress', { direction: 'upload', cloudConfig })
      .catch(reason => String(reason));
    const phases = host.eventsNamed('data-governance-sync-progress').map(event => (event as { phase: string }).phase);
    const audit = ports.saveSyncAudit.mock.calls.map(([request]) => request.outcome.kind);
    const fresh = await createStorage(cloudConfig);
    const bytes = await fresh.get(key);
    const opened = bytes && Buffer.from(bytes).toString();
    const writes = ftp.server.commands.filter(command => command === 'RNTO format.json');
    expect(injected, String(result)).toBe(1);
    expect(permit.release).toHaveBeenCalledTimes(1);
    expect(providerService.isSyncCancelled()).toBe(false);
    const pending = [...ftp.server.files.keys()].filter(k => k.includes('/locks/') || k.includes('.tmp-'));
    if (step === 'RNFR' && failure !== 'healthy') {
      // FTP cannot conditionally delete the selected path. It may already belong to a new writer.
      expect(pending).toEqual([selected]);
      expect(JSON.parse(sent)).toMatchObject({ format_version: 4, min_client: 3 });
      expect(ftp.server.files.get(selected)?.toString()).toBe(replaced ? 'new owner' : sent);
      expect(ftp.server.commands.filter(line => line.startsWith('STOR format.json.tmp-'))).toHaveLength(1);
      expect(ftp.server.commands.some(line => line.startsWith('DELE format.json.tmp-'))).toBe(false);
    } else expect(pending).toEqual([]);
    if (failure === 'healthy') {
      expect(result).toMatchObject({ success: true });
      expect(writes).toHaveLength(1);
      expect(JSON.parse(opened!)).toMatchObject({ format_version: 4, min_client: 3 });
      expect(audit).toEqual(['started', 'complete']);
      expect(phases.at(-1)).toBe('completed');
      expect(settings.save).toHaveBeenCalledWith('data_governance.last_sync_at', expect.any(String));
    } else {
      if (failure === 'cancel') expect(await cancelled).toBe(true);
      if (step === 'RNTO') {
        // The server already received RNTO. Cancellation cannot recall it or justify a replay.
        expect.soft(writes).toEqual(['RNTO format.json']);
        expect.soft(JSON.parse(opened!)).toMatchObject({ format_version: 4, min_client: 3 });
      } else {
        expect.soft(writes).toEqual([]);
        expect.soft(opened).toEqual(peer);
      }
      expect.soft(result).toContain(failure === 'expiry' ? '同步租约心跳已失效' : '同步已取消');
      expect.soft(audit).toEqual(['started', failure === 'expiry' ? 'failed' : 'cancelled']);
      expect.soft(phases.filter(phase => phase === 'failed' || phase === 'completed')).toEqual(['failed']);
      expect.soft(settings.save).not.toHaveBeenCalled();
    }
  } finally {
    await ftp.server.close();
    await host.dispose();
    storage.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

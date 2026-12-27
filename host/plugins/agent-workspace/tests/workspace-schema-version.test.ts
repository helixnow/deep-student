import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { newSleepBlockData } from '../api.ts';
import { migrateWorkspaceSchema } from '../repository/schema.ts';
import { WorkspaceDatabase } from '../src/workspace/database.ts';
import { createWorkspaceHost } from './host-support.ts';

const id = 'ws_old';
const seed = new URL('./fixtures/wp063/ws_ws_old.db', import.meta.url);

async function setup() {
  const { host, storage } = await createWorkspaceHost({ native: false });
  const coordinator = host.ctx.agentWorkspace;
  onTestFinished(async () => {
    try {
      if (!coordinator.isInMaintenanceMode()) await coordinator.enterMaintenanceMode();
    } catch {
      coordinator.shutdownAllSleeps();
    } finally {
      await host.dispose();
      storage.dispose();
    }
  });
  const release = vi.fn();
  const deleteSessionV2 = vi.fn();
  host.ctx.provide('governance', { tryAcquireOperationGuard: () => ({ release }) });
  host.ctx.provide('chatSession', { deleteSessionV2 });
  await storage.migrations.migrateSingle('chat_v2');
  const chat = storage.database('chat_v2');
  // The journal shares the opener, but chat_v2 does not use the workspace schema version.
  chat.exec(`
    INSERT INTO workspace_index (workspace_id, name, creator_session_id, created_at, updated_at)
    VALUES ('ws_old', '旧工作区📚', 'creator_old', 'now', 'now');
    PRAGMA user_version = 99;
  `);
  const dir = join(storage.locations.activeDir, 'workspaces');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `ws_${id}.db`);
  const open = storage.openFile.bind(storage);
  const opened = vi.spyOn(storage, 'openFile');
  const closed = vi.spyOn(storage, 'close');
  const io = {
    open: (path: string, mustExist?: boolean) => storage.openFile(path, { profile: 'workspace', mustExist }),
    openForRecovery: vi.fn((path: string) => storage.openFile(path, { profile: 'plain', mustExist: true })),
    openReadOnly: (path: string) => storage.openFile(path, { profile: { readonly: true }, mustExist: true }),
    close: (db: SqlExecutor) => storage.close(db as DatabaseHandle),
  };

  function install(version: number, extraSql = '') {
    copyFileSync(seed, file);
    const db = storage.openFile(file, { mustExist: true });
    try {
      // DELETE makes a premature switch to WAL observable even after the last handle closes.
      if (version !== 1) db.exec(`PRAGMA journal_mode = DELETE; PRAGMA user_version = ${version}`);
      if (version === 0) db.exec('ALTER TABLE subagent_task RENAME COLUMN initial_task TO task_content');
      if (version === 3 || version === -1) {
        db.exec(`
          ALTER TABLE context ADD COLUMN future_note TEXT;
          UPDATE context SET future_note = 'preserve me';
          DROP INDEX idx_agent_workspace;
        `);
      }
      if (extraSql) db.exec(extraSql);
      expect(db.pluck('PRAGMA user_version')).toBe(version);
    } finally { storage.close(db); }
  }

  function snapshot() {
    return {
      files: readdirSync(dir).sort(),
      sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
      mtime: statSync(file, { bigint: true }).mtimeNs,
      index: chat.all('SELECT * FROM workspace_index'),
      intents: chat.all('SELECT * FROM __file_deletion_journal'),
      outbox: chat.all('SELECT * FROM __workspace_deletion_queue'),
    };
  }

  function expectRejected(operation: () => unknown) {
    const before = snapshot();
    const live = opened.mock.calls.length - closed.mock.calls.length;
    expect(operation).toThrow(/user_version/);
    expect(snapshot()).toEqual(before);
    expect(opened.mock.calls.length - closed.mock.calls.length).toBe(live);
    expect(host.eventsNamed('workspace_closed')).toEqual([]);
    expect(deleteSessionV2).not.toHaveBeenCalled();
  }
  return { coordinator, io, dir, file, storage, open, opened, release, install, snapshot, expectRejected };
}

describe.each([3, -1])('workspace user_version=%i', version => {
  it.each([true, false])('rejects create(mustExist=%s) before schema writes or cancelling a ready deletion', async mustExist => {
    const { io, dir, install, snapshot, expectRejected } = await setup();
    if (!mustExist) {
      install(2);
      WorkspaceDatabase.deleteDatabase(io, dir, id);
    }
    install(version);
    if (!mustExist) {
      expect(snapshot().intents).toMatchObject([{ state: 'ready' }]);
      expect(snapshot().outbox).toHaveLength(1);
    }
    expectRejected(() => WorkspaceDatabase.create(io, dir, id, undefined, mustExist).close());
  });

  it('refuses physical deletion before preparing an intent or removing the index', async () => {
    const { io, dir, install, expectRejected } = await setup();
    // A closed WAL-mode file has no sidecars. Even a read-only SQLite open can create them.
    install(version, 'PRAGMA journal_mode = WAL');
    expectRejected(() => WorkspaceDatabase.deleteDatabase(io, dir, id));
  });

  it('rejects an unsupported main file with an empty WAL without creating shared memory', async () => {
    const { file, install, coordinator, expectRejected } = await setup();
    install(version, 'PRAGMA journal_mode = WAL');
    writeFileSync(file + '-wal', '');
    expectRejected(() => coordinator.getWorkspace(id));
  });

  it('drains a cached handle without checkpointing an upgraded workspace during maintenance', async () => {
    const { coordinator, io, file, install, snapshot } = await setup();
    install(2);
    expect(coordinator.getWorkspace(id)?.id).toBe(id);
    const writer = io.open(file, true);
    try {
      writer.exec(`PRAGMA wal_autocheckpoint=0; PRAGMA user_version=${version}`);
      const before = snapshot(), wal = readFileSync(file + '-wal');
      await coordinator.enterMaintenanceMode();
      expect(snapshot()).toEqual(before);
      expect(readFileSync(file + '-wal')).toEqual(wal);
      expect(() => coordinator.exitMaintenanceMode()).toThrow(/user_version/);
      expect(coordinator.isInMaintenanceMode()).toBe(false);
      expect(coordinator.getWorkspace(id)).toBeNull();
      await expect(coordinator.enterMaintenanceMode()).rejects.toThrow(/maintenance/);
      writer.exec('PRAGMA user_version=2');
      coordinator.exitMaintenanceMode();
      expect(coordinator.getWorkspace(id)?.id).toBe(id);
    } finally { io.close(writer); }
  });

  it('checks the effective SQLite version when only the WAL contains the incompatible version', async () => {
    const { coordinator, io, file, opened, install, expectRejected } = await setup();
    install(2);
    const writer = io.open(file, true);
    try {
      writer.exec(`PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = ${version}`);
      expect(readFileSync(file).readInt32BE(60)).toBe(2);
      expect(writer.pluck('PRAGMA user_version')).toBe(version);
      const wal = readFileSync(`${file}-wal`);
      expectRejected(() => coordinator.getWorkspace(id));
      expect(opened).toHaveBeenCalledWith(file, expect.objectContaining({ profile: { readonly: true }, mustExist: true }));
      expect(readFileSync(`${file}-wal`).equals(wal)).toBe(true);
    } finally { io.close(writer); }
  });

  it('rejects cached reads, writes, close and delete after another connection upgrades in place', async () => {
    const { coordinator, io, file, install, expectRejected } = await setup();
    install(2);
    expect(coordinator.listAgents(id)).toHaveLength(1);
    const writer = io.open(file, true);
    try {
      writer.exec(`ALTER TABLE context ADD COLUMN future_note TEXT;
        UPDATE context SET future_note = 'preserve me'; PRAGMA user_version = ${version}`);
      const wal = readFileSync(`${file}-wal`);
      expectRejected(() => coordinator.getWorkspace(id));
      expectRejected(() => coordinator.setContext(id, '上下文📚', 'overwrite', 'creator_old'));
      expectRejected(() => coordinator.closeWorkspace(id));
      expectRejected(() => coordinator.deleteWorkspace(id));
      expect(writer.pluck('SELECT future_note FROM context')).toBe('preserve me');
      expect(readFileSync(`${file}-wal`).equals(wal)).toBe(true);
      writer.exec('PRAGMA user_version = 2');
      expect(coordinator.getWorkspace(id)?.status).toBe('active');
    } finally { io.close(writer); }
  });

  it('blocks writes through task and sleep managers acquired before an in-place upgrade', async () => {
    const { coordinator, io, file, install } = await setup();
    install(2);
    const tasks = coordinator.getTaskManager(id);
    const sleeps = coordinator.getSleepManager(id);
    const sleep = newSleepBlockData(id, 'creator_old', [], { type: 'result_message' });
    const writer = io.open(file, true);
    try {
      writer.exec(`PRAGMA user_version = ${version}`);
      expect.soft(() => tasks.getTask('task_old')).toThrow(/user_version/);
      expect.soft(() => tasks.markRunning('task_old')).toThrow(/user_version/);
      expect.soft(() => sleeps.beginSleep(sleep)).toThrow(/user_version/);
      expect.soft(writer.pluck("SELECT status FROM subagent_task WHERE id = 'task_old'")).toBe('pending');
      expect(writer.pluck('SELECT COUNT(*) FROM sleep_block WHERE id = ?', [sleep.id])).toBe(0);
    } finally { io.close(writer); }
  });

  it('rechecks the actual connection before recreating a missing index or migrating a replacement', async () => {
    const { io, dir, file, storage, install, snapshot } = await setup();
    install(2);
    let replacement: ReturnType<typeof snapshot> | undefined;
    const swappingIo = {
      ...io,
      open(path: string, mustExist?: boolean) {
        if (path !== file) return io.open(path, mustExist);
        install(version);
        replacement = snapshot();
        // Isolate schema writes from the WAL side effect of the normal writable profile.
        return storage.openFile(path, { profile: 'plain', mustExist });
      },
    };
    expect(() => WorkspaceDatabase.create(swappingIo, dir, id, undefined, true).close()).toThrow(/user_version/);
    expect(snapshot()).toEqual(replacement);
  });

  it.each(['getWorkspace', 'isMemberOrCreatorSession', 'closeWorkspace', 'deleteWorkspace'] as const)(
    'propagates the error through %s and leaves the owner able to retry', async method => {
      const { coordinator, install, release, expectRejected } = await setup();
      install(version);
      expectRejected(() => method === 'isMemberOrCreatorSession'
        ? coordinator.isMemberOrCreatorSession(id, 'creator_old')
        : coordinator[method](id));
      expect(coordinator.loadedWorkspaceIds()).toEqual([]);
      if (method === 'deleteWorkspace') expect(release).toHaveBeenCalledOnce();
      install(2);
      expect(coordinator.getWorkspace(id)?.status).toBe('active');
    },
  );

  it.each(['lookup', 'instance'])('keeps the %s cache fail-closed until a compatible file is restored', async cache => {
    const { coordinator, install, snapshot, expectRejected } = await setup();
    install(2);
    expect(coordinator.getWorkspace(id)?.id).toBe(id);
    const tasks = cache === 'instance' ? coordinator.getTaskManager(id) : null;
    const sleeps = cache === 'instance' ? coordinator.getSleepManager(id) : null;
    expect(coordinator.loadedWorkspaceIds()).toEqual(cache === 'instance' ? [id] : []);
    await coordinator.enterMaintenanceMode();
    install(version);
    expectRejected(() => coordinator.exitMaintenanceMode());
    expect(coordinator.isInMaintenanceMode()).toBe(false);
    const before = snapshot();
    expect(coordinator.getWorkspace(id)).toBeNull();
    expect(() => coordinator.closeWorkspace(id)).toThrow(/maintenance/);
    expect(() => coordinator.deleteWorkspace(id)).toThrow(/maintenance/);
    expect(() => coordinator.setContext(id, '上下文📚', 'overwrite', 'creator_old')).toThrow(/maintenance/);
    await expect(coordinator.enterMaintenanceMode()).rejects.toThrow(/maintenance/);
    if (tasks && sleeps) {
      expect(() => tasks.markRunning('task_old')).toThrow(/maintenance/);
      const sleep = newSleepBlockData(id, 'creator_old', [], { type: 'result_message' });
      expect(() => sleeps.beginSleep(sleep)).toThrow(/maintenance/);
    }
    expect(snapshot()).toEqual(before);
    install(2);
    coordinator.exitMaintenanceMode();
    expect(coordinator.isInMaintenanceMode()).toBe(false);
    coordinator.setContext(id, '上下文📚', 'recovered', 'creator_old');
    expect(coordinator.getContext(id, '上下文📚')?.value).toBe('recovered');
  });
});

// A real integrity diagnostic that is visible on a read-only connection.
const damage = `
    CREATE TABLE damaged (value TEXT);
    INSERT INTO damaged VALUES (NULL);
    PRAGMA writable_schema = ON;
    UPDATE sqlite_schema SET sql = 'CREATE TABLE damaged (value TEXT NOT NULL)' WHERE name = 'damaged';
    PRAGMA writable_schema = RESET;
  `;

it.each([undefined, null, '', '  ', 0, 'SQLITE_BUSY', 'unknown'])('stops on an inconclusive quick_check (%s)', async result => {
  const { io, dir, file, install, snapshot } = await setup();
  install(2);
  const before = snapshot();
  const probe = io.openReadOnly(file);
  const pluck = vi.spyOn(probe, 'pluck').mockReturnValueOnce(2).mockReturnValueOnce(result);
  const open = vi.fn(io.open);
  expect(() => WorkspaceDatabase.create({ ...io, open, openReadOnly: () => probe }, dir, id)).toThrow(/quick_check/);
  expect(pluck).toHaveBeenLastCalledWith('PRAGMA quick_check');
  expect(io.openForRecovery).not.toHaveBeenCalled();
  expect(open.mock.calls.some(([source]) => source === file)).toBe(false);
  expect(snapshot()).toEqual(before);
});

it.each(['SQLITE_BUSY', 'SQLITE_LOCKED'])('never opens for writing after quick_check throws %s', async sqliteCode => {
  const { io, dir, file, install, snapshot } = await setup();
  install(2);
  const before = snapshot();
  const probe = io.openReadOnly(file);
  vi.spyOn(probe, 'pluck').mockReturnValueOnce(2).mockImplementationOnce(() => {
    throw Object.assign(new Error('database is locked'), { sqliteCode });
  });
  const open = vi.fn(io.open);
  expect(() => WorkspaceDatabase.create({ ...io, open, openReadOnly: () => probe }, dir, id)).toThrow(/locked/);
  expect(io.openForRecovery).not.toHaveBeenCalled();
  expect(open.mock.calls.some(([source]) => source === file)).toBe(false);
  expect(snapshot()).toEqual(before);
});

it('requires the same integrity diagnostic on a fresh read before moving any files', async () => {
  const { io, dir, file, install, snapshot } = await setup();
  install(2);
  const before = snapshot();
  const probe = io.openReadOnly(file);
  vi.spyOn(probe, 'pluck').mockReturnValueOnce(2).mockReturnValueOnce('NULL value in damaged.value');
  const openReadOnly = vi.fn(io.openReadOnly).mockReturnValueOnce(probe);
  const open = vi.fn(io.open);
  expect(() => WorkspaceDatabase.create({ ...io, open, openReadOnly }, dir, id)).toThrow(/diagnosis changed/);
  expect(openReadOnly).toHaveBeenCalledTimes(2);
  expect(io.openForRecovery).not.toHaveBeenCalled();
  expect(open.mock.calls.some(([source]) => source === file)).toBe(false);
  expect(snapshot()).toEqual(before);
});

it.each(['replace', 'upgrade', 'lock', 'wal'])('does not archive a database changed after diagnosis (%s)', async change => {
  const { io, dir, file, install, snapshot, storage } = await setup();
  install(2, damage);
  const writer = change === 'replace' ? null : storage.openFile(file, { profile: 'plain', mustExist: true });
  if (change === 'wal') writer!.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=2');
  let expected: ReturnType<typeof snapshot> | undefined;
  let wal: Buffer | undefined;
  let probe: SqlExecutor | undefined;
  const open = vi.fn(io.open);
  const guarded = {
    ...io, open,
    openReadOnly(path: string) { probe = io.openReadOnly(path); return probe; },
    close(db: SqlExecutor) {
      io.close(db);
      if (db !== probe || expected) return;
      if (change === 'replace') {
        renameSync(file, file + '.old');
        install(3);
      } else if (change === 'lock') writer!.exec('BEGIN EXCLUSIVE');
      else writer!.exec('PRAGMA user_version=3');
      if (change === 'wal') wal = readFileSync(file + '-wal');
      expected = snapshot();
    },
  };
  try {
    expect(() => WorkspaceDatabase.create(guarded, dir, id).close()).toThrow(/locked|changed|user_version/);
    expect(expected).toBeDefined();
    expect(snapshot()).toEqual(expected);
    if (wal) expect(readFileSync(file + '-wal')).toEqual(wal);
    expect(open.mock.calls.some(([source]) => source === file)).toBe(false);
  } finally {
    if (writer) storage.close(writer);
  }
});

it.each(['BEGIN IMMEDIATE', 'BEGIN'])('preserves a damaged database in use under %s without sidecars', async begin => {
  const { io, storage, dir, file, install, snapshot } = await setup();
  install(2, damage);
  const holder = storage.openFile(file, { profile: 'plain', mustExist: true });
  try {
    holder.exec(begin);
    expect(holder.pluck('SELECT count(*) FROM damaged')).toBe(1);
    const before = snapshot();
    const open = vi.fn(io.open);
    expect(() => WorkspaceDatabase.create({ ...io, open }, dir, id).close()).toThrow(/locked|busy/i);
    expect(io.openForRecovery).toHaveBeenCalledExactlyOnceWith(file);
    expect(open.mock.calls.some(([source]) => source === file)).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(holder.pluck('PRAGMA user_version')).toBe(2);
  } finally { storage.close(holder); }
});

it.each(['rollback', 'wal', 'exclusive wal'])('does not move an active %s database based on a copy', async mode => {
  const { io, storage, dir, file, install, snapshot } = await setup();
  install(2, damage);
  const writer = storage.openFile(file, { profile: 'plain', mustExist: true });
  try {
    if (mode === 'exclusive wal') writer.exec('PRAGMA locking_mode=EXCLUSIVE');
    if (mode !== 'rollback') writer.exec('PRAGMA journal_mode=WAL');
    writer.exec('BEGIN EXCLUSIVE');
    if (mode === 'rollback') writer.exec("UPDATE context SET updated_by='pending'");
    const before = snapshot();
    const open = vi.fn(io.open);
    expect(() => WorkspaceDatabase.create({ ...io, open }, dir, id).close()).toThrow();
    expect(open.mock.calls.some(([source]) => source === file)).toBe(false);
    expect(snapshot()).toEqual(before);
  } finally { storage.close(writer); }
});

it('allows a healthy live WAL reader to update its shared-memory read marks', async () => {
  const { io, storage, dir, file, install } = await setup();
  install(2);
  const writer = storage.openFile(file, { profile: 'workspace', mustExist: true });
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA user_version=2');
    const reopened = WorkspaceDatabase.create(io, dir, id);
    try { expect(reopened.getConnection().pluck('PRAGMA user_version')).toBe(2); }
    finally { reopened.close(); }
    expect(readdirSync(dir).some(name => name.includes('.bak-'))).toBe(false);
  } finally { storage.close(writer); }
});

it.each([2, 3])('quarantines a failed quick_check only for a supported version (user_version=%i)', async version => {
  const { io, dir, file, install, expectRejected } = await setup();
  install(version, damage);
  const probe = io.openReadOnly(file);
  try { expect(probe.pluck('PRAGMA quick_check')).toMatch(/NULL value in damaged/); }
  finally { io.close(probe); }
  const create = () => WorkspaceDatabase.create(io, dir, id).close();
  if (version === 3) {
    expectRejected(create);
  } else {
    const before = readFileSync(file);
    create();
    const saved = readdirSync(dir).filter(name => /^ws_ws_old\.db\.bak-\d+$/.test(name));
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(dir, saved[0]!))).toEqual(before);
  }
});

it('retains each damaged database and its journals alongside older backups', async () => {
  const { io, dir, file, install } = await setup();
  const previous = file + '.corrupt-1';
  writeFileSync(previous, 'previous');
  const expected = new Map<string, Buffer>();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    for (const marker of ['first', 'second']) {
      install(2, damage + " CREATE TABLE marker AS SELECT '" + marker + "' AS value");
      const original = readFileSync(file);
      writeFileSync(file + '-journal', Buffer.alloc(0));
      WorkspaceDatabase.create(io, dir, id).close();
      const backups = readdirSync(dir).filter(name => /^ws_ws_old\.db\.bak-\d+$/.test(name));
      const next = backups.filter(name => !expected.has(name));
      expect(next).toHaveLength(1);
      expected.set(next[0]!, original);
    }
    expect(expected.size).toBe(2);
    for (const [name, original] of expected) {
      expect(readFileSync(join(dir, name))).toEqual(original);
      expect(statSync(join(dir, name + '.journal')).size).toBe(0);
    }
    expect(readFileSync(previous, 'utf8')).toBe('previous');
  } finally { clock.mockRestore(); }
});

it.each(['open', 'pragma'])('does not delete, close or rebind a workspace after a transient %s failure', async phase => {
  const { coordinator, file, install, storage, snapshot, open, opened, release } = await setup();
  install(2);
  const writer = storage.openFile(file, { profile: 'workspace' });
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0; PRAGMA user_version=3');
    const before = snapshot();
    opened.mockImplementation((path, options) => {
      if (path !== file) return open(path, options);
      const fail = (): never => { throw Object.assign(new Error('database is locked'), { sqliteCode: 'SQLITE_BUSY' }); };
      if (phase === 'open') fail();
      const db = open(path, options);
      vi.spyOn(db, 'pluck').mockImplementation(fail);
      return db;
    });
    expect.soft(() => coordinator.getWorkspace(id)).toThrow(/locked/);
    expect.soft(() => coordinator.deleteWorkspace(id)).toThrow(/locked/);
    expect(release).toHaveBeenCalledOnce();
    expect(snapshot()).toEqual(before);
  } finally { storage.close(writer); }
});

it('does not interpret a missing PRAGMA result as version zero', async () => {
  const { storage, file, install, snapshot } = await setup();
  install(0);
  const before = snapshot();
  const db = storage.openFile(file, { mustExist: true });
  try {
    vi.spyOn(db, 'pluck').mockReturnValueOnce(undefined);
    expect(() => migrateWorkspaceSchema(db)).toThrow(/user_version/);
  } finally { storage.close(db); }
  expect(snapshot()).toEqual(before);
});

it.each([0, 1, 2])('opens supported user_version=%i and preserves historical task data on reopen', async version => {
  const { io, dir, install } = await setup();
  install(version);
  for (let pass = 0; pass < 2; pass++) {
    const db = WorkspaceDatabase.create(io, dir, id, undefined, true);
    try {
      expect(db.getConnection().pluck('PRAGMA user_version')).toBe(2);
      expect(db.getConnection().pluck('SELECT initial_task FROM subagent_task')).toBe('历史任务📚');
    } finally { db.close(); }
  }
});

import { mkdtemp, readFile } from 'node:fs/promises';
import { readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { strictEqual } from 'node:assert';
import { createWebCrypto } from '../../crypto/web.ts';
import { createNodeFiles } from '../../files/index.ts';
import { createMobileSecrets } from '../../secrets/mobile.ts';
import { MobileBackupService, type MobileBackupContext } from '../backup.ts';

function openFixture(bytes: Uint8Array, onVacuum: (path: string, bytes: Uint8Array) => void) {
  const db = new Database(Buffer.from(bytes));
  return {
    close: () => db.close(),
    exec(sql: string) {
      db.exec(sql);
      const vacuum = /^VACUUM INTO '(.*)'$/.exec(sql);
      if (vacuum) {
        const destination = vacuum[1]!.replaceAll("''", "'");
        onVacuum(destination, new Uint8Array(readFileSync(destination)));
        renameSync(destination, `${destination}.${randomUUID()}`);
      }
    },
    prepare(sql: string) {
      const statement = db.prepare(sql);
      const rows = statement.raw().iterate() as IterableIterator<unknown[]>;
      let current: unknown[] = [];
      return {
        step: () => { const row = rows.next(); current = row.value ?? []; return !row.done; },
        get: (column: number) => current[column],
        finalize: () => rows.return?.(),
      };
    },
  };
}

export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

/** Real SQLite and filesystem. Only the SAH pool handle boundary is adapted for Node. */
export async function mobileBackupFixture(onRelease?: () => void) {
  const root = await mkdtemp(join(tmpdir(), 'dstu-mobile-backup-'));
  const active = join(root, 'active');
  const store = createNodeFiles({ roots: [{ name: 'appData', path: root }], backupRoot: join(root, 'backups') });
  const dbs = new Map<string, Uint8Array>();
  let maintenance = false;
  let drainEdit: (() => void) | undefined;
  const names = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
  for (const name of names) {
    const path = join(root, `original-${name}.db`);
    const db = new Database(path);
    db.exec("CREATE TABLE probe (message TEXT); INSERT INTO probe VALUES ('old message')");
    if (name === 'vfs') {
      db.exec(`CREATE TABLE blobs (hash TEXT, relative_path TEXT, size INTEGER, ref_count INTEGER);
        CREATE TABLE files (blob_hash TEXT, compressed_blob_hash TEXT, preview_json TEXT)`);
      // The file FK is enough to require the blob even with stale ref_count = 0.
      db.prepare('INSERT INTO blobs VALUES (?, ?, ?, 0)').run(hash('original PDF'), 'file.pdf', 12);
      db.prepare('INSERT INTO files (blob_hash) VALUES (?)').run(hash('original PDF'));
    }
    db.close();
    dbs.set(name, new Uint8Array(await readFile(path)));
  }
  const key = 'eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHg=';
  await store.writeAtomic(join(root, '.master_key'), key);
  await store.writeAtomic(join(active, 'vfs_blobs', 'file.pdf'), 'original PDF', { createParents: true });
  const runtime = {
    exists: (path: string) => dbs.has(path),
    open: (path: string) => openFixture(dbs.get(path)!, (destination, bytes) => {
      if (names.includes(path)) strictEqual(maintenance, true);
      dbs.set(destination, bytes);
    }),
    exportFile: (path: string) => dbs.get(path)!,
    unlink: (path: string) => dbs.delete(path),
    importDb: async (path: string, bytes: Uint8Array) => { dbs.set(path, bytes.slice()); return bytes.length; },
  };
  const release = () => { onRelease?.(); maintenance = false; };
  const crypto = createWebCrypto();
  const localSettings = new Map<string, string>();
  const ctx = {
    app: { version: '0.20.0', dataDir: root }, crypto, logger: () => ({ info() {}, warn() {} }),
    settings: { get: (key: string) => localSettings.get(key) ?? null },
    secrets: createMobileSecrets(store, crypto, root),
    get(name: string) { return name === 'settings' ? this.settings : name === 'secrets' ? this.secrets : undefined; },
  };
  const backup = new MobileBackupService({
    ctx,
    files: store,
    storage: {
      locations: { baseDir: root, activeDir: active },
      pathOf: (name: string) => name,
      openFile(path: string, options?: { profile?: { readonly?: boolean } }) {
        const db = new Database(Buffer.from(dbs.get(path)!));
        return {
          iterate: (sql: string, params: unknown[] = []) => db.prepare(sql).iterate(...params),
          all: (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
          pluck: (sql: string, params: unknown[] = []) => db.prepare(sql).pluck().get(...params),
          run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...params),
          exec: (sql: string) => db.exec(sql),
          close() { if (!options?.profile?.readonly) dbs.set(path, db.serialize()); db.close(); },
        };
      },
      close: (db: { close(): void }) => db.close(),
      enterMaintenance: async (databases: string[]) => {
        drainEdit?.();
        maintenance = true;
        return { databases, release };
      },
    },
    runtime,
  } as unknown as MobileBackupContext);
  return { root, active, store, dbs, key, backup, runtime, release, ctx, localSettings,
    get maintenance() { return maintenance; },
    set drainEdit(callback: () => void) { drainEdit = callback; },
  };
}

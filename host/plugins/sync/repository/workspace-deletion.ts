import type { StorageService } from '../../../platform/storage/api.ts';
import { dirname, join } from '../../../platform/util/path.ts';
import { calculateFileHash } from '../../sync-providers/api.ts';
import { fs, localRuntime } from '../src/local-runtime.ts';
import { checkpointWorkspace, checkLocalWorkspaceVersion, needsWorkspaceRollback, verifyWorkspaceIntegrity } from './workspace-files.ts';

const sidecars = ['-wal', '-shm', '-journal'] as const;
const suffixes = ['', ...sidecars] as const;

function metadata(file: string) {
  try { return fs.lstatSync(file); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function stamp(file: string) {
  const stat = metadata(file);
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('工作区数据库和日志必须为普通文件');
  const stats = fs.statBigSync(file);
  const { dev, ino, size, mtimeNs, ctimeNs } = stats;
  if (dev === undefined || ino === undefined || ctimeNs === undefined ||
      (typeof dev === 'number' && !Number.isSafeInteger(dev)) ||
      (typeof ino === 'number' && !Number.isSafeInteger(ino))) throw new Error('无法核实工作区文件身份');
  return { stats, size, mtimeNs, file: `${dev}:${ino}`, identity: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` };
}

// Keep the original inode and any logs outside the workspace asset tree.
// The hard link itself is a durable, exclusive pending record, even if the
// process stops between unlinking the live file and saving the conflict.
function recoveryDirectory(active: string, create = false) {
  const dir = join(active, '.workspace-recovery');
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = metadata(dir);
  if (stat && !stat.isDirectory()) throw new Error('工作区恢复目录不是普通目录');
  return stat ? dir : null;
}

export function pendingWorkspaceRecoveries(active: string) {
  const pending = new Map<string, string>();
  const dir = recoveryDirectory(active);
  if (dir) {
    const groups = new Map<string, string[]>();
    for (const name of fs.readdirSync(dir)) {
      const id = /^(ws_[a-zA-Z0-9_-]+)\.db(?:-wal|-shm|-journal)?$/u.exec(name)?.[1];
      if (!id) continue;
      const files = groups.get(id) ?? [];
      files.push(join(dir, name));
      groups.set(id, files);
    }
    for (const [id, files] of groups) {
      // A sidecar can be the only remaining evidence. Never point at a
      // presumed main file or suggest moving a log into the live database.
      pending.set(id, `${id}: 工作区有未处理的恢复文件 ${files.sort().join('、')}。恢复备份或切换数据槽前，请先停止写入，另存整组文件并核对冲突副本（如有）。`);
    }
  }
  return pending;
}

function readGroup(base: string) {
  const root = dirname(base);
  if (fs.existsSync(root) && !fs.lstatSync(root).isDirectory()) throw new Error('工作区目录不是普通目录');
  return suffixes.map(suffix => stamp(base + suffix));
}

function saveLateCommit(
  storage: StorageService, id: string, path: string, raw: string,
  logs: ReturnType<typeof readGroup>, link: (from: string, to: string) => void,
  move: (from: string, to: string) => void,
): never {
  const token = globalThis.crypto.randomUUID();
  const conflict = `${path}.conflict-${token}`;
  try {
    // Do not yield or open the replacement with the previous database's WAL.
    for (const [i, suffix] of sidecars.entries()) {
      const log = logs[i];
      if (!log) continue;
      if (stamp(raw + suffix) || stamp(path + suffix)?.file !== log.file) throw new Error('工作区日志已更换');
      move(path + suffix, raw + suffix);
      if (stamp(raw + suffix)?.file !== log.file) throw new Error('无法核对隔离的工作区日志');
    }
    const group = readGroup(raw);
    const [, wal, , journal] = group;
    const check = () => {
      if (readGroup(raw).some((file, i) => file?.identity !== group[i]?.identity) ||
          sidecars.some(suffix => stamp(path + suffix))) throw new Error('恢复期间工作区日志发生变化');
    };
    check();
    if (wal?.size && journal?.size) throw new Error('无法同时恢复 WAL 和回滚日志');

    // An external writer may still hold the originals. Rebuild the wal-index
    // from the frames on a private copy and publish only its verified main file.
    const scratch = join(dirname(raw), `snapshot-${token}`);
    fs.mkdirSync(scratch, { mode: 0o700 });
    try {
      const copy = join(scratch, 'workspace.db');
      fs.copyFileSync(raw, copy);
      if (wal?.size) fs.copyFileSync(raw + '-wal', copy + '-wal');
      if (journal?.size) fs.copyFileSync(raw + '-journal', copy + '-journal');
      check();
      checkpointWorkspace(storage, copy, id, wal?.size);
      if (sidecars.some(suffix => stamp(copy + suffix)?.size)) throw new Error('工作区恢复副本仍依赖日志');
      verifyWorkspaceIntegrity(storage, copy, id);
      check();
      link(copy, conflict);
    } finally {
      // Even a read-only integrity check can recreate -shm and an empty -wal.
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  } catch (error) {
    throw new Error(`工作区日志恢复失败，已保留原始文件 ${raw}: ${String(error)}`);
  }
  throw new Error(`工作区在替换或删除期间发生变化，请检查保留的冲突副本 ${conflict} 和原始文件 ${raw}`);
}

/** Capture before an asynchronous decision, including absence. A later file
 * can be an unrelated replacement even when the name, size and mtime match. */
export function workspaceDeletionGuard(path: string) {
  const read = (base = path) => readGroup(base);
  const before = read();
  const [main, wal, shm] = before;
  const journalIndex = suffixes.indexOf('-journal');
  let journal = before[journalIndex];
  if (!main && (wal || shm || journal)) throw new Error('工作区主库缺失，已保留孤立日志');
  if (wal && journal && (wal.size || journal.size)) throw new Error('工作区同时存在 WAL 和回滚日志，已保留原文件');
  if (main?.size === 0n && (wal?.size || shm?.size || journal?.size)) throw new Error('工作区主库为空，已保留日志');
  const modifiedNs = main && wal?.size && wal.mtimeNs > main.mtimeNs ? wal.mtimeNs : main?.mtimeNs;
  let pinnedContents: string | undefined;
  let recoveredDigest: string | undefined;
  function check() {
    if (read().some((current, i) => current?.identity !== before[i]?.identity)) {
      throw new Error('工作区数据库或日志发生变化，已暂停操作');
    }
  }

  async function pinContents() {
    check();
    // A live WAL must be checked through the SQLite locking protocol.
    if (!main || shm) return;
    const current = await contents();
    if (pinnedContents !== undefined && current !== pinnedContents) {
      throw new Error('工作区数据库或日志内容已改变，已暂停操作');
    }
    pinnedContents = current;
    return current;
  }

  async function checkPinnedContents() {
    if (pinnedContents === undefined) check();
    else await pinContents();
  }

  // On Unix even SQLite's read-only hot-journal probe can update the
  // journal's ctime. Accept only that metadata change around SQLite calls,
  // after rechecking the original inode, mtime and the entire pinned group.
  async function recheckJournal() {
    const next = stamp(path + '-journal');
    if (!journal || !next || next.identity === journal.identity) return;
    if (!pinnedContents || next.file !== journal.file || next.size !== journal.size || next.mtimeNs !== journal.mtimeNs) {
      throw new Error('检查期间工作区回滚日志发生变化，已暂停操作');
    }
    before[journalIndex] = next;
    journal = next;
    await pinContents();
  }

  async function inspect<T>(storage: StorageService, id: string, visit: (source: string, populated: boolean) => Promise<T> | T) {
    check();
    if (!main) throw new Error('工作区数据库已不存在');
    if (shm) {
      checkLocalWorkspaceVersion(storage, path, id);
      throw new Error('无法确认工作区独占访问，已保留数据库和日志');
    }
    // A hot rollback changes the main file mtime. Recover only on a private
    // copy until the remote delete succeeds, or a retry can resurrect the DB.
    let scratch: string | undefined;
    try {
      let source = path;
      if (journal) await pinContents();
      const hot = journal?.size && needsWorkspaceRollback(storage, path);
      if (hot) await recheckJournal();
      if (wal || hot) {
        // Pin the complete raw group before copying any member. Recovery
        // consumes the scratch logs, so verify both groups before SQLite runs.
        const original = await pinContents();
        const tmp = fs.tmpDir();
        if (!tmp) throw new Error('无法取得工作区校验临时目录');
        scratch = await fs.mkdtemp(join(tmp, 'ds-workspace-'));
        source = join(scratch, 'workspace.db');
        for (const [i, suffix] of suffixes.entries()) {
          if (!before[i]) continue;
          check();
          await fs.copyFileDurably(path + suffix, source + suffix);
        }
        const staged = read(source);
        if (staged.some((file, i) => file?.size !== before[i]?.size) ||
            await contents(source) !== original || await contents() !== original ||
            read(source).some((file, i) => file?.identity !== staged[i]?.identity)) {
          throw new Error('复制期间工作区数据库或日志内容发生变化，已暂停操作');
        }
      }
      const populated = checkpointWorkspace(storage, source, id, wal?.size);
      if (journal && source === path) await recheckJournal();
      check();
      return await visit(source, populated);
    } finally {
      if (scratch) await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  async function contents(base = path) {
    const hashes = [];
    for (const [i, suffix] of suffixes.entries()) {
      if (!before[i]) continue;
      check();
      hashes.push(await calculateFileHash(base + suffix));
    }
    check();
    return hashes.join(':');
  }

  async function backup(storage: StorageService, id: string, save: (source: string) => Promise<string>) {
    check();
    if (!main) return;
    const proof = await inspect(storage, id, async source => {
      const digest = await calculateFileHash(source);
      const original = pinnedContents ?? (journal ? await contents() : digest);
      check();
      const copy = await save(source);
      const saved = stamp(copy);
      if (!saved) throw new Error('工作区冲突副本丢失，已暂停操作');
      const verify = () => {
        if (stamp(copy)?.identity !== saved.identity || sidecars.some(suffix => stamp(copy + suffix))) {
          throw new Error('工作区冲突副本或其日志发生变化，已暂停操作');
        }
      };
      return {
        verify,
        async recheck() {
          // Even the metadata change time can be coarse on removable media.
          verify();
          if (await calculateFileHash(copy) !== digest || await contents() !== original) {
            throw new Error('工作区数据库、日志或冲突副本内容已改变，已暂停操作');
          }
          verify();
          recoveredDigest = digest;
        },
      };
    });
    // A commit can also land during conflict-copy creation or scratch
    // cleanup. Reject it before the caller issues a remote deletion.
    await proof.recheck();
    return proof;
  }

  async function finish(storage: StorageService, id: string, removeMain: boolean) {
    check();
    if (!main) return;
    const { linkSync: link, renameSync: move } = localRuntime();
    if (!link || !move || !recoveredDigest) throw new Error('无法保留工作区原文件，已暂停操作');
    let recoveredIdentity: string | undefined;
    let retained: string | undefined;
    // Even the first stat after recovery can fail. Bind timestamp repair to
    // the original inode and the committed bytes verified before recovery.
    const restoreEditTime = async () => {
      if ((!journal?.size && !wal?.size) || modifiedNs === undefined || !recoveredDigest) return;
      const recovered = read();
      const [current, pending, shared, rollback] = recovered;
      if (current?.file !== main.file || current.mtimeNs === modifiedNs || pending?.size || shared || rollback?.size ||
          (recoveredIdentity && current.identity !== recoveredIdentity)) return;
      if (await calculateFileHash(path) !== recoveredDigest) return;
      if (!read().some((file, i) => file?.identity !== recovered[i]?.identity)) {
        await fs.setModifiedTime?.(path, modifiedNs, undefined, current.stats);
      }
    };
    // A different process can commit and close between SQLite releasing
    // its lock and the actual rename/unlink. Keep the old inode reachable
    // until its final bytes are proven to match the independent backup.
    const settle = async () => {
      if (retained) {
        const held = stamp(retained);
        const [live, ...logs] = read();
        if (held?.file !== main.file) throw new Error('工作区保留文件发生变化，已暂停操作');
        if (live?.file !== main.file) {
          if (logs.some(Boolean)) saveLateCommit(storage, id, path, retained, logs, link, move);
          const digest = await calculateFileHash(retained);
          const lateLogs = sidecars.map(suffix => stamp(path + suffix));
          const raw = retained;
          if (lateLogs.some(Boolean) || digest !== recoveredDigest || stamp(raw)?.identity !== held.identity ||
              sidecars.some(suffix => stamp(raw + suffix))) {
            saveLateCommit(storage, id, path, raw, lateLogs, link, move);
          }
        }
        fs.rmSync(retained);
        // Linking and unlinking change ctime, including on a failed rename.
        // Never restore the timestamp on different bytes or a different inode.
        if (live?.file === main.file) recoveredIdentity = stamp(path)?.identity;
      }
      await restoreEditTime();
    };
    try {
      checkpointWorkspace(storage, path, id);
      if (journal) await recheckJournal();
      const [current, pending, shared, rollback] = read();
      if (!current || current.file !== main.file || pending?.size || shared ||
          (rollback && rollback.identity !== journal?.identity)) {
        throw new Error('无法确认工作区日志已安全处理，已暂停操作');
      }
      recoveredIdentity = current.identity;
      if (pending) fs.rmSync(path + '-wal');
      if (rollback) fs.rmSync(path + '-journal');
      if (pending || rollback) {
        const [remaining, ...logs] = read();
        if (remaining?.identity !== current.identity || logs.some(Boolean)) throw new Error('清理期间工作区发生变化，已保留主库');
      }
      const dir = recoveryDirectory(dirname(dirname(path)), true);
      if (!dir) throw new Error('无法创建工作区恢复目录');
      const hold = join(dir, id + '.db');
      if (sidecars.some(suffix => stamp(hold + suffix))) throw new Error('工作区有未处理的恢复日志');
      link(path, hold);
      retained = hold;
      if (stamp(hold)?.file !== current.file || stamp(path)?.file !== current.file ||
          sidecars.some(suffix => stamp(path + suffix))) throw new Error('保留工作区原文件时数据库发生变化');
      if (!removeMain) return settle;
      fs.rmSync(path);
    } catch (error) {
      await settle();
      throw error;
    }
    await settle();
  }
  return {
    present: !!main, modifiedNs, changedInWal: modifiedNs !== main?.mtimeNs,
    check, pinContents, checkPinnedContents, inspect, backup, finish,
  };
}

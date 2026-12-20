import { fs } from '../src/local-runtime.ts';
import { dirname } from '../../../platform/util/path.ts';
import { CommandError } from '../../../kernel/api.ts';
import type { CoordinatedDatabaseName, DatabaseHandle, StorageService } from '../../../platform/storage/api.ts';
import type { PathsService } from '../../../platform/paths/api.ts';
import type { BatchQuarantineResult } from '../api.ts';
import { buildIdColumnMap } from './conflict-commands.ts';
import { retryQuarantinedChange } from '../repository/quarantine.ts';
import { isMasterySubjectSource, type MasteryHooks } from '../repository/apply-databases.ts';
import { listQuarantineIds, sqliteTableExists } from '../repository/conflicts.ts';
import { activeV5HeadCommit, hydrateV5HeadCommitFromState } from '../repository/v5-head-commit.ts';

const databases: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function open(storage: StorageService, name: CoordinatedDatabaseName): DatabaseHandle {
  const path = storage.pathOf(name);
  if (!fs.existsSync(dirname(path))) throw new Error(`unable to open database file: ${path}`);
  return storage.openFile(path, { profile: 'plain' });
}

function refreshMastery(name: CoordinatedDatabaseName, db: DatabaseHandle, mastery: MasteryHooks | undefined,
  appliedTables: ReadonlySet<string>): void {
  try {
    if (name === 'vfs' && appliedTables.has('mastery_events')) {
      if (!mastery) throw new Error('掌握度服务不可用');
      mastery.recomputeAllStatesWithConn(db);
      mastery.syncAllLearnerProfiles();
    } else if ([...appliedTables].some(table => isMasterySubjectSource(name, table))) {
      mastery?.refreshMissingSubjects?.();
    }
  } catch (error) {
    throw new CommandError(`隔离记录已应用，刷新掌握度或学习画像失败: ${message(error)}`);
  }
}

/** commands_sync.rs:4233-4255 `data_governance_retry_quarantine`。 */
export async function retryQuarantine(
  storage: StorageService,
  paths: PathsService,
  databaseName: string,
  quarantineId: number,
  mastery?: MasteryHooks,
): Promise<boolean> {
  const name = databases.find(value => value === databaseName);
  if (!name) throw new CommandError(`未知数据库: ${databaseName}`);
  let db: DatabaseHandle;
  try {
    db = open(storage, name);
  } catch (error) {
    throw new CommandError(`打开数据库 ${databaseName} 失败: ${message(error)}`);
  }
  try {
    if (!sqliteTableExists(db, '__sync_quarantine')) return false;
    let applied: boolean;
    const appliedTables = new Set<string>();
    try {
      const device = await paths.deviceId();
      for (let commit = activeV5HeadCommit(db); commit; commit = activeV5HeadCommit(db)) await commit;
      hydrateV5HeadCommitFromState(storage, name, db);
      applied = retryQuarantinedChange(db, quarantineId, buildIdColumnMap(), device, false,
        { onApplied: change => appliedTables.add(change.table_name) });
    } catch (error) {
      throw new CommandError(`重试隔离记录失败: ${message(error)}`);
    }
    refreshMastery(name, db, mastery, appliedTables);
    return applied;
  } finally {
    storage.close(db);
  }
}

/** commands_sync.rs:4294-4350 `data_governance_retry_all_quarantine`。 */
export async function retryAllQuarantine(storage: StorageService, paths: PathsService,
  mastery?: MasteryHooks): Promise<BatchQuarantineResult> {
  let success = 0;
  let failed = 0;
  const errors: string[] = [];
  const device = await paths.deviceId();
  for (const name of databases) {
    if (!fs.existsSync(storage.pathOf(name))) continue;
    let db: DatabaseHandle;
    try {
      db = open(storage, name);
    } catch {
      continue;
    }
    try {
      for (let commit = activeV5HeadCommit(db); commit; commit = activeV5HeadCommit(db)) await commit;
      if (!sqliteTableExists(db, '__sync_quarantine')) continue;
      hydrateV5HeadCommitFromState(storage, name, db);
      let quarantineIds;
      try {
        quarantineIds = listQuarantineIds(db);
      } catch (error) {
        throw new CommandError(message(error));
      }
      const idColumns = buildIdColumnMap();
      const appliedTables = new Set<string>();
      for (const quarantineId of quarantineIds) {
        try {
          if (retryQuarantinedChange(db, quarantineId, idColumns, device, false,
            { onApplied: change => appliedTables.add(change.table_name) })) {
            success += 1;
          } else {
            errors.push(`记录 ${quarantineId}: 重试后仍未能应用`);
            failed += 1;
          }
        } catch (error) {
          errors.push(`记录 ${quarantineId}: ${message(error)}`);
          failed += 1;
        }
      }
      refreshMastery(name, db, mastery, appliedTables);
    } finally {
      storage.close(db);
    }
  }
  return { success, failed, errors };
}

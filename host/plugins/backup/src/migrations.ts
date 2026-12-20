/** Desktop and mobile compatibility must follow the same pure definitions as the migrator. */
import { VFS_MIGRATIONS } from '../../../platform/storage/migration/definitions/vfs.ts';
import { CHAT_V2_MIGRATIONS } from '../../../platform/storage/migration/definitions/chat_v2.ts';
import { LLM_USAGE_MIGRATIONS } from '../../../platform/storage/migration/definitions/llm_usage.ts';
import { MISTAKES_MIGRATIONS_LIST } from '../../../platform/storage/migration/definitions/mistakes.ts';

export type CoordinatedId = 'vfs' | 'chat_v2' | 'mistakes' | 'llm_usage';

/** `DatabaseId::all_ordered()`：拓扑序，无依赖优先。 */
export const DATABASE_IDS: readonly CoordinatedId[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];

/** `DatabaseId::dependencies()`。 */
export const DATABASE_DEPENDENCIES: Readonly<Record<CoordinatedId, readonly CoordinatedId[]>> = {
  vfs: [],
  llm_usage: [],
  chat_v2: ['vfs'],
  mistakes: ['vfs'],
};

const VERSIONS: Readonly<Record<CoordinatedId, readonly number[]>> = {
  vfs: VFS_MIGRATIONS.map(migration => migration.refineryVersion),
  chat_v2: CHAT_V2_MIGRATIONS.map(migration => migration.refineryVersion),
  mistakes: MISTAKES_MIGRATIONS_LIST.map(migration => migration.refineryVersion),
  llm_usage: LLM_USAGE_MIGRATIONS.map(migration => migration.refineryVersion),
};

/** `MigrationSet::latest_version()`：最后一项的 refinery_version，空集合为 0。 */
export function latestVersion(id: CoordinatedId): number {
  const versions = VERSIONS[id];
  return versions.length === 0 ? 0 : versions[versions.length - 1]!;
}

/** `MigrationSet::pending(current)`：`refinery_version > current` 的数量。 */
export function pendingCount(id: CoordinatedId, current: number): number {
  let count = 0;
  for (const version of VERSIONS[id]) if (version > current) count += 1;
  return count;
}

/** `get_migration_set(id.as_str())`：未知 id 返回 undefined。 */
export function migrationVersions(id: string): readonly number[] | undefined {
  return Object.hasOwn(VERSIONS, id) ? VERSIONS[id as CoordinatedId] : undefined;
}

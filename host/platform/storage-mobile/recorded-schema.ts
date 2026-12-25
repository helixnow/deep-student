/**
 * 移动端只读 schema 指纹核对：不新建、对齐或覆盖 `__governance_schema_fingerprints`。
 * 只在调用方提供的独立内存库执行随包迁移 SQL，规范文本与哈希与桌面/Rust 逐字节一致。
 */
import { sha256HexSync } from '../crypto/sync.ts';
import type { CoordinatedDatabaseName } from '../storage/api.ts';
import type { MigrationDef } from '../storage/migration/definitions.ts';
import { MigrationError, errorText } from '../storage/migration/errors.ts';
import type { VerifierConnection } from '../storage/migration/verifier.ts';

export interface FingerprintScratch extends VerifierConnection {
  exec(sql: string): void;
  close(): void;
}

interface FingerprintMigrations {
  readonly databaseName: CoordinatedDatabaseName;
  readonly migrations: readonly MigrationDef[];
}

const SCHEMA_FINGERPRINT_TABLE = '__governance_schema_fingerprints';

const CHAT_V2_SESSION_TAGS_SYNC_VERSION = 20260711;
const CHAT_V2_SESSION_TAGS_PREVIOUS_VERSION = 20260528;
const CHAT_V2_WORKSPACE_DELETION_JOURNAL_VERSION = 20260721;
const CHAT_V2_WORKSPACE_DELETION_JOURNAL_PREVIOUS_VERSION = 20260720;
const CHAT_V2_WORKSPACE_DELETION_JOURNAL_LEGACY_SCOPE_VERSION = 20260719;
const CHAT_V2_WORKSPACE_DELETION_JOURNAL_LEGACY_FINGERPRINT = '50871351ff82068328d59089f21a2b400be006e15be136ce5991d8e2d41fabd6';

interface KnownPriorScopeRecoverySpec {
  readonly targetVersion: number;
  readonly previousVersion: number;
  readonly acceptedRecordedScopeVersions: readonly number[];
  readonly acceptedRecordedFingerprints: readonly string[];
  readonly validateCurrentSchemaAgainstTarget: boolean;
  readonly migrationName: string;
  readonly addedTables: readonly string[];
  readonly addedIndexes: readonly string[];
  readonly addedTriggers: readonly string[];
}

const CHAT_V2_KNOWN_PRIOR_SCOPE_RECOVERIES: readonly KnownPriorScopeRecoverySpec[] = [
  {
    targetVersion: CHAT_V2_SESSION_TAGS_SYNC_VERSION,
    previousVersion: CHAT_V2_SESSION_TAGS_PREVIOUS_VERSION,
    acceptedRecordedScopeVersions: [CHAT_V2_SESSION_TAGS_PREVIOUS_VERSION],
    acceptedRecordedFingerprints: [],
    validateCurrentSchemaAgainstTarget: false,
    migrationName: 'session_tags_sync_coverage',
    addedTables: [],
    addedIndexes: [],
    addedTriggers: [
      'trg__change_log_session_tags_delete',
      'trg__change_log_session_tags_insert',
      'trg__change_log_session_tags_update',
    ],
  },
  {
    targetVersion: CHAT_V2_WORKSPACE_DELETION_JOURNAL_VERSION,
    previousVersion: CHAT_V2_WORKSPACE_DELETION_JOURNAL_PREVIOUS_VERSION,
    acceptedRecordedScopeVersions: [
      CHAT_V2_WORKSPACE_DELETION_JOURNAL_PREVIOUS_VERSION,
      CHAT_V2_WORKSPACE_DELETION_JOURNAL_LEGACY_SCOPE_VERSION,
    ],
    acceptedRecordedFingerprints: [CHAT_V2_WORKSPACE_DELETION_JOURNAL_LEGACY_FINGERPRINT],
    validateCurrentSchemaAgainstTarget: true,
    migrationName: 'workspace_deletion_intent_journal',
    addedTables: ['__file_deletion_journal'],
    addedIndexes: ['idx__file_deletion_journal_recovery', 'idx__file_deletion_journal_target'],
    addedTriggers: ['trg__workspace_deletion_queue_published'],
  },
];

const UTF8 = new TextEncoder();

function byteCompare(a: string, b: string): number {
  const left = UTF8.encode(a);
  const right = UTF8.encode(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  return left.length - right.length;
}

class SortedNameSet {
  private readonly items: readonly string[];

  constructor(values: Iterable<string>) {
    this.items = Object.freeze([...new Set(values)].sort(byteCompare));
  }

  has(name: string): boolean {
    return this.items.includes(name);
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.items[Symbol.iterator]();
  }

  toArray(): readonly string[] {
    return this.items;
  }

  isSubsetOf(other: SortedNameSet): boolean {
    return this.items.every(name => other.has(name));
  }

  difference(other: SortedNameSet): string[] {
    return this.items.filter(name => !other.has(name));
  }
}

interface SchemaFingerprintScope {
  readonly tables: SortedNameSet;
  readonly indexes: SortedNameSet;
  readonly triggers: SortedNameSet;
}

interface SchemaFingerprint {
  readonly hash: string;
  readonly canonicalSchema: string;
  readonly scope: SchemaFingerprintScope;
}

function db<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw MigrationError.database(errorText(error), error);
  }
}

type ReplayedMigrations = ReadonlyArray<readonly [version: number, sql: string]>;

const SCOPE_CACHE_MAX_ENTRIES = 32;
const scopeCache: Array<{ readonly replayed: ReplayedMigrations; readonly scope: SchemaFingerprintScope }> = [];

function replayedMigrations(set: FingerprintMigrations, schemaVersion: number): ReplayedMigrations {
  return set.migrations.filter(m => m.refineryVersion <= schemaVersion).map(m => [m.refineryVersion, m.sql] as const);
}

function sameReplay(a: ReplayedMigrations, b: ReplayedMigrations): boolean {
  return a.length === b.length && a.every(([version, sql], i) => version === b[i]![0] && sql === b[i]![1]);
}

function hashCanonicalSchema(canonical: string): string {
  return sha256HexSync(canonical);
}

function rustLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

function filterCanonicalSchemaToScope(canonical: string, scope: SchemaFingerprintScope): string {
  let filtered = '';
  let includeCurrentTable = false;
  let includeContinuation = false;
  for (const line of rustLines(canonical)) {
    if (line.startsWith('table:')) {
      includeContinuation = false;
      includeCurrentTable = scope.tables.has(line.slice('table:'.length));
      if (includeCurrentTable) filtered += `${line}\n`;
      continue;
    }
    if (line.startsWith('col:')) {
      includeContinuation = false;
      if (includeCurrentTable) filtered += `${line}\n`;
      continue;
    }
    if (line.startsWith('idx:')) {
      includeContinuation = false;
      const indexName = line.slice(4).split(':')[0] ?? '';
      if (includeCurrentTable && scope.indexes.has(indexName)) {
        filtered += `${line}\n`;
        includeContinuation = true;
      }
      continue;
    }
    if (line.startsWith('trg:')) {
      includeContinuation = false;
      const triggerName = line.slice(4).split(':')[0] ?? '';
      if (includeCurrentTable && scope.triggers.has(triggerName)) {
        filtered += `${line}\n`;
        includeContinuation = true;
      }
      continue;
    }
    if (includeContinuation) filtered += `${line}\n`;
  }
  return filtered;
}

function matchesLegacyBroadScope(canonical: string | null, current: SchemaFingerprint): boolean {
  return canonical !== null && hashCanonicalSchema(filterCanonicalSchemaToScope(canonical, current.scope)) === current.hash;
}

function exists(conn: VerifierConnection, sql: string, params: readonly string[]): boolean {
  return db(() => conn.pluck<number>(sql, params) === 1);
}

type ObjectDefinition = readonly [string, string, string, string] | undefined;

function schemaObjectDefinition(conn: VerifierConnection, objectType: string, name: string): ObjectDefinition {
  const row = db(() =>
    conn.get<{ type: string; name: string; tbl_name: string; sql: string }>(
      `SELECT type, name, tbl_name, IFNULL(sql, '') AS sql
             FROM sqlite_master WHERE type = ?1 AND name = ?2`,
      [objectType, name],
    ),
  );
  return row === undefined ? undefined : [row.type, row.name, row.tbl_name, row.sql];
}

function sameDefinition(a: ObjectDefinition, b: ObjectDefinition): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.every((v, i) => v === b[i]);
}

function scopeDeltaMatches(previous: SchemaFingerprintScope, current: SchemaFingerprintScope, spec: KnownPriorScopeRecoverySpec): boolean {
  const matches = (prev: SortedNameSet, cur: SortedNameSet, expectedAdded: readonly string[]) => {
    const expected = new SortedNameSet(expectedAdded).toArray();
    const diff = cur.difference(prev);
    return prev.isSubsetOf(cur) && diff.length === expected.length && diff.every((name, i) => name === expected[i]);
  };
  return (
    matches(previous.tables, current.tables, spec.addedTables) &&
    matches(previous.indexes, current.indexes, spec.addedIndexes) &&
    matches(previous.triggers, current.triggers, spec.addedTriggers)
  );
}

function migrationManagedTables(scratch: VerifierConnection): string[] {
  return db(() =>
    scratch.all<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type='table' AND name NOT LIKE 'sqlite_%'
         AND name != 'refinery_schema_history' AND name != ?1
       ORDER BY name`,
      [SCHEMA_FINGERPRINT_TABLE],
    ).map(row => row.name),
  );
}

function createFingerprintReader<T extends FingerprintScratch>(openScratch: () => T) {
  function buildMigrationScratch(set: FingerprintMigrations, schemaVersion: number): T {
    const scratch = db(openScratch);
    try {
      for (const migration of set.migrations) {
        if (migration.refineryVersion <= schemaVersion) db(() => scratch.exec(migration.sql));
      }
    } catch (error) {
      scratch.close();
      throw error;
    }
    return scratch;
  }

  function computeScopeFromScratch(set: FingerprintMigrations, schemaVersion: number): SchemaFingerprintScope {
    const scratch = buildMigrationScratch(set, schemaVersion);
    try {
      const tables = migrationManagedTables(scratch);
      const indexes = db(() =>
        scratch.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name"),
      );
      const triggers = db(() => scratch.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name"));
      return Object.freeze({
        tables: new SortedNameSet(tables),
        indexes: new SortedNameSet(indexes.map(r => r.name)),
        triggers: new SortedNameSet(triggers.map(r => r.name)),
      });
    } finally {
      scratch.close();
    }
  }

  function computeSchemaFingerprintScope(set: FingerprintMigrations, schemaVersion: number): SchemaFingerprintScope {
    const replayed = replayedMigrations(set, schemaVersion);
    const cached = scopeCache.find(entry => sameReplay(entry.replayed, replayed));
    if (cached !== undefined) return cached.scope;
    const scope = computeScopeFromScratch(set, schemaVersion);
    if (scopeCache.length >= SCOPE_CACHE_MAX_ENTRIES) scopeCache.shift();
    scopeCache.push({ replayed, scope });
    return scope;
  }

  function computeSchemaFingerprint(
    conn: VerifierConnection,
    set: FingerprintMigrations,
    schemaVersion: number,
    scope: SchemaFingerprintScope = computeSchemaFingerprintScope(set, schemaVersion),
  ): SchemaFingerprint {
    let canonical = '';
    for (const table of scope.tables) {
      canonical += `table:${table}\n`;
      if (!exists(conn, "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [table])) {
        canonical += `missing_table:${table}\n`;
        continue;
      }
      const escaped = table.replaceAll("'", "''");
      const columns = db(() =>
        conn.all<{ cid: number; name: string; type: string | null; notnull: number; dflt_value: string | null; pk: number }>(
          `PRAGMA table_info('${escaped}')`,
        ),
      );
      for (const c of columns) {
        canonical += `col:${c.cid}:${c.name}:${c.type ?? ''}:${c.notnull}:${c.dflt_value ?? ''}:${c.pk}\n`;
      }
      const indexes = db(() =>
        conn.all<{ name: string; sql: string }>(
          "SELECT name, IFNULL(sql, '') AS sql FROM sqlite_master                     WHERE type='index' AND tbl_name = ?1 AND name NOT LIKE 'sqlite_autoindex%'                     ORDER BY name",
          [table],
        ),
      );
      for (const index of indexes) {
        if (!scope.indexes.has(index.name)) continue;
        canonical += `idx:${index.name}:${index.sql}\n`;
      }
      const triggers = db(() =>
        conn.all<{ name: string; sql: string }>(
          "SELECT name, IFNULL(sql, '') AS sql FROM sqlite_master                     WHERE type='trigger' AND tbl_name = ?1                     ORDER BY name",
          [table],
        ),
      );
      for (const trigger of triggers) {
        if (!scope.triggers.has(trigger.name)) continue;
        canonical += `trg:${trigger.name}:${trigger.sql}\n`;
      }
    }
    for (const index of scope.indexes) {
      if (!exists(conn, "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name=?1)", [index])) {
        canonical += `missing_idx:${index}\n`;
      }
    }
    for (const trigger of scope.triggers) {
      if (!exists(conn, "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?1)", [trigger])) {
        canonical += `missing_trg:${trigger}\n`;
      }
    }
    return { hash: hashCanonicalSchema(canonical), canonicalSchema: canonical, scope };
  }

  function isKnownChatV2PriorScopeFingerprint(
    conn: VerifierConnection,
    id: CoordinatedDatabaseName,
    set: FingerprintMigrations,
    schemaVersion: number,
    storedHash: string,
    storedCanonicalSchema: string | null,
    current: SchemaFingerprint,
  ): boolean {
    if (id !== 'chat_v2' || set.databaseName !== 'chat_v2') return false;
    const spec = CHAT_V2_KNOWN_PRIOR_SCOPE_RECOVERIES.find(s => s.targetVersion === schemaVersion);
    if (spec === undefined) return false;
    if (storedCanonicalSchema === null) return false;
    if (hashCanonicalSchema(storedCanonicalSchema) !== storedHash) return false;
    const targetPosition = set.migrations.findIndex(m => m.refineryVersion === schemaVersion);
    if (targetPosition === -1) return false;
    const target = set.migrations[targetPosition]!;
    const previousVersion = targetPosition > 0 ? set.migrations[targetPosition - 1]!.refineryVersion : undefined;
    if (target.name !== spec.migrationName || previousVersion !== spec.previousVersion) return false;
    const previousScope = computeSchemaFingerprintScope(set, spec.previousVersion);
    if (!scopeDeltaMatches(previousScope, current.scope, spec)) return false;
    const scratch = buildMigrationScratch(set, schemaVersion);
    try {
      if (spec.validateCurrentSchemaAgainstTarget) {
        const expectedCurrent = computeSchemaFingerprint(scratch, set, schemaVersion);
        if (current.canonicalSchema !== expectedCurrent.canonicalSchema) return false;
        let recordedScopeMatches = false;
        for (const recordedVersion of spec.acceptedRecordedScopeVersions) {
          const recordedScratch = buildMigrationScratch(set, recordedVersion);
          try {
            const expectedRecorded = computeSchemaFingerprint(recordedScratch, set, recordedVersion);
            if (expectedRecorded.canonicalSchema === storedCanonicalSchema) {
              recordedScopeMatches = true;
              break;
            }
          } finally {
            recordedScratch.close();
          }
        }
        const knownHistorical = spec.acceptedRecordedFingerprints.includes(storedHash);
        if (!recordedScopeMatches && !knownHistorical) return false;
      } else {
        const currentInPrevious = filterCanonicalSchemaToScope(current.canonicalSchema, previousScope);
        if (currentInPrevious !== storedCanonicalSchema) return false;
      }
      for (const [objectType, names] of [
        ['table', spec.addedTables],
        ['index', spec.addedIndexes],
        ['trigger', spec.addedTriggers],
      ] as const) {
        for (const name of names) {
          const actual = schemaObjectDefinition(conn, objectType, name);
          const expected = schemaObjectDefinition(scratch, objectType, name);
          if (actual === undefined || !sameDefinition(actual, expected)) return false;
        }
      }
    } finally {
      scratch.close();
    }
    return true;
  }

  return { computeSchemaFingerprint, isKnownChatV2PriorScopeFingerprint };
}

/**
 * 只读核对当前版本，不新建、对齐或覆盖指纹。没有规范文本的早期库仍由迁移契约校验。
 * 范围由随包迁移 SQL 在独立内存库中重建，不能由归档中的旧记录决定或执行归档里的 SQL。
 */
export function verifyRecordedSchema(
  conn: VerifierConnection,
  id: CoordinatedDatabaseName,
  version: number,
  migrations: readonly MigrationDef[],
  openScratch: (() => FingerprintScratch) | undefined,
): void {
  if (version === 0) return;
  if (!Number.isSafeInteger(version) || version < 0) throw MigrationError.database(`${id}: 迁移历史版本无效`);
  if (!conn.all<{ name: string }>(`PRAGMA table_info(${SCHEMA_FINGERPRINT_TABLE})`).some(row => row.name === 'canonical_schema')) return;
  const rows = conn.all<{ fingerprint: string; canonical_schema: string }>(
    `SELECT fingerprint, canonical_schema FROM ${SCHEMA_FINGERPRINT_TABLE}
       WHERE database_id = ?1 AND schema_version = ?2 AND canonical_schema IS NOT NULL LIMIT 2`,
    [id, version],
  );
  if (!rows.length) return;
  const fail = (): never => {
    throw new MigrationError({ kind: 'VerificationFailed', version, reason: `Schema fingerprint drift detected at v${version} (db: ${id})` });
  };
  const { fingerprint, canonical_schema: canonical } = rows[0]!;
  if (rows.length !== 1 || typeof canonical !== 'string' || hashCanonicalSchema(canonical) !== fingerprint) fail();
  if (!openScratch) throw MigrationError.database(`${id}: 旧库指纹校验需要独立的内存数据库`);
  const reader = createFingerprintReader(openScratch);
  const set: FingerprintMigrations = { databaseName: id, migrations };
  const current = reader.computeSchemaFingerprint(conn, set, version);
  // 空范围不能作为宽范围兼容的依据，否则过滤会把任意历史记录都变成空串。
  if (current.scope.tables.toArray().length === 0) fail();
  if (current.hash === fingerprint || matchesLegacyBroadScope(canonical, current)) return;
  if (!reader.isKnownChatV2PriorScopeFingerprint(conn, id, set, version, fingerprint, canonical, current)) fail();
}

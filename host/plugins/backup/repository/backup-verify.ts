import { parsePluginId } from '../../../kernel/plugin-id.ts';
import type { SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import type { BackupManifest } from '../src/manifest-model.ts';
import { assertDatabaseAssetEvidence, databaseAssetReferences, workspaceDatabaseMatches } from '../src/vfs-attachments.ts';

type ManagedValue = string | number | boolean | null | ManagedValue[] | { [field: string]: ManagedValue };

interface ManagedDataEnvelope {
  pluginId: string;
  namespace: string;
  key: string;
  revision: string;
  ancestors: string[];
  schemaVersion: number;
  minWriterVersion: number;
  deleted: boolean;
  value: Record<string, ManagedValue> | null;
}

interface ManagedDataRow {
  plugin: string;
  namespace: string;
  key: string;
  branches: string;
  count: number;
  size: number;
  retired: string;
}

const MANAGED_VERIFY_ERROR = '无法验证受管插件数据，请保留原始备份并检查兼容版本';
const MANAGED_MAX_BYTES = 8 * 1024 * 1024;
const MANAGED_MAX_VALUE_BYTES = 64 * 1024;
const MANAGED_MAX_BRANCHES = 4096;
const MANAGED_MAX_DEPTH = 128;
const MANAGED_ENVELOPE_FIELDS: readonly string[] = [
  'pluginId', 'namespace', 'key', 'revision', 'ancestors',
  'schemaVersion', 'minWriterVersion', 'deleted', 'value',
];
const MANAGED_NAMESPACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MANAGED_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MANAGED_SHA256_RE = /^[0-9a-f]{64}$/;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function failManaged(): never {
  throw new Error('MANAGED_DATA_INVALID');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function checkManagedRevision(revision: unknown): asserts revision is string {
  if (typeof revision !== 'string' || !revision || revision.includes('\0')) failManaged();
}

function checkManagedVersion(version: unknown): asserts version is number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) failManaged();
}

function cloneManagedJson(value: unknown, depth = 0, budget = { remaining: MANAGED_MAX_BYTES }): ManagedValue {
  if (depth > MANAGED_MAX_DEPTH) failManaged();
  budget.remaining -= typeof value === 'string' ? value.length + 2 : 1;
  if (budget.remaining < 0) failManaged();
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!Array.isArray(value) && !isPlainObject(value)) failManaged();
  const keys = Object.keys(value);
  const array = Array.isArray(value);
  if (Reflect.ownKeys(value).length !== keys.length + Number(array)) failManaged();
  if (array && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) failManaged();
  const field = (key: string): ManagedValue => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) failManaged();
    return cloneManagedJson(descriptor.value, depth + 1, budget);
  };
  return array ? keys.map(field) : Object.fromEntries(keys.sort().map(key => [key, field(key)]));
}

function parseManagedEnvelope(input: unknown): ManagedDataEnvelope {
  const copy = cloneManagedJson(input);
  if (!isPlainObject(copy) || Object.keys(copy).some(key => !MANAGED_ENVELOPE_FIELDS.includes(key))) failManaged();
  const record = copy as unknown as ManagedDataEnvelope;
  const { pluginId, namespace, key, revision, ancestors, schemaVersion, minWriterVersion, deleted, value } = record;
  const plugin = typeof pluginId === 'string' ? parsePluginId(pluginId) : null;
  if (!plugin || plugin.official) failManaged();
  if (typeof namespace !== 'string' || !MANAGED_NAMESPACE_RE.test(namespace)) failManaged();
  if (typeof key !== 'string' || !MANAGED_KEY_RE.test(key)) failManaged();
  checkManagedRevision(revision);
  checkManagedVersion(schemaVersion);
  checkManagedVersion(minWriterVersion);
  if (schemaVersion < minWriterVersion || typeof deleted !== 'boolean') failManaged();
  if (deleted ? value !== null : !isPlainObject(value)) failManaged();
  if (utf8ByteLength(JSON.stringify(value)) > MANAGED_MAX_VALUE_BYTES) failManaged();
  if (!Array.isArray(ancestors)) failManaged();
  for (const ancestor of ancestors) checkManagedRevision(ancestor);
  if (new Set(ancestors).size !== ancestors.length || ancestors.includes(revision)) failManaged();
  if (utf8ByteLength(JSON.stringify(record)) > MANAGED_MAX_BYTES) failManaged();
  return record;
}

function canonicalManaged(record: ManagedDataEnvelope): string {
  return JSON.stringify({ ...record, ancestors: [...record.ancestors].sort() });
}

function managedHeads(records: ManagedDataEnvelope[]): ManagedDataEnvelope[] {
  const known = new Map<string, ManagedDataEnvelope>();
  for (const record of records) {
    const previous = known.get(record.revision);
    if (previous && canonicalManaged(previous) !== canonicalManaged(record)) failManaged();
    known.set(record.revision, record);
  }
  const retired = new Set<string>();
  for (const record of known.values()) {
    const history = new Set(record.ancestors);
    for (const ancestor of history) {
      retired.add(ancestor);
      const parent = known.get(ancestor);
      if (!parent) continue;
      if (parent.schemaVersion > record.schemaVersion || parent.minWriterVersion > record.minWriterVersion) failManaged();
      if (parent.ancestors.some(id => !history.has(id))) failManaged();
    }
  }
  return [...known.values()].filter(record => !retired.has(record.revision));
}

function validateManagedRecords(records: unknown): ManagedDataEnvelope[] {
  if (!Array.isArray(records)) failManaged();
  const entries = Array.from(records, parseManagedEnvelope);
  const groups = new Map<string, ManagedDataEnvelope[]>();
  for (const entry of entries) {
    const identity = JSON.stringify([entry.pluginId, entry.namespace, entry.key]);
    const group = groups.get(identity) ?? [];
    group.push(entry);
    groups.set(identity, group);
  }
  const usage = new Map<string, { count: number; size: number }>();
  for (const group of groups.values()) {
    for (const entry of managedHeads(group)) {
      const total = usage.get(entry.pluginId) ?? { count: 0, size: 0 };
      total.count++;
      total.size += utf8ByteLength(JSON.stringify(entry));
      if (total.count > MANAGED_MAX_BRANCHES || total.size > MANAGED_MAX_BYTES) failManaged();
      usage.set(entry.pluginId, total);
    }
  }
  return entries;
}

function parseStoredManagedJson(text: unknown): unknown {
  if (typeof text !== 'string') failManaged();
  try { return JSON.parse(text); }
  catch { failManaged(); }
}

function unpackManagedRow(row: ManagedDataRow): ManagedDataEnvelope[] {
  const records = validateManagedRecords(parseStoredManagedJson(row.branches));
  if (
    !records.length
    || records.length !== row.count
    || utf8ByteLength(row.branches) - row.count - 1 !== row.size
    || managedHeads(records).length !== records.length
    || records.some(r => r.pluginId !== row.plugin || r.namespace !== row.namespace || r.key !== row.key)
  ) failManaged();
  const entries = parseStoredManagedJson(row.retired);
  if (!Array.isArray(entries)) failManaged();
  const ancestors = new Set(records.flatMap(record => record.ancestors));
  const retired = new Map<string, string>();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) failManaged();
    const [revision, digest] = entry as [unknown, unknown];
    checkManagedRevision(revision);
    if (
      !ancestors.has(revision)
      || retired.has(revision)
      || typeof digest !== 'string'
      || !MANAGED_SHA256_RE.test(digest)
    ) failManaged();
    retired.set(revision, digest);
  }
  return records;
}

/** Validate every `__managed_data` row synchronously without pagination caps or optional plugin-services imports. */
export function verifyManagedDataSnapshot(db: SqlExecutor): void {
  try {
    let hasTable = false;
    for (const _ of db.iterate("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__managed_data' COLLATE NOCASE")) {
      hasTable = true;
      break;
    }
    if (!hasTable) return;
    const allRecords: ManagedDataEnvelope[] = [];
    for (const row of db.iterate<ManagedDataRow>('SELECT * FROM __managed_data ORDER BY plugin, namespace, key')) {
      for (const record of unpackManagedRow(row)) allRecords.push(record);
    }
    validateManagedRecords(allRecords);
  } catch {
    throw new Error(MANAGED_VERIFY_ERROR);
  }
}

/** `refinery_schema_history` 是否存在（备份时记录 schema_versions）。 */
export function hasRefineryHistory(db: SqlExecutor): boolean {
  return Number(db.pluck<number>(
    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='refinery_schema_history' COLLATE NOCASE)",
  )) === 1;
}

/** `SELECT MAX(version) FROM refinery_schema_history`；空表为 0。 */
export function maxRefineryVersion(db: SqlExecutor): number {
  return Number(db.pluck<number>('SELECT MAX(version) FROM refinery_schema_history') ?? 0);
}

/** `PRAGMA integrity_check` 的首列结果（Rust `query_row`）。 */
export function integrityCheck(db: SqlExecutor): string {
  return String(db.pluck<unknown>('PRAGMA integrity_check'));
}

/** Compare the frozen database with actual restore destinations, including historical flat files. */
export function verifyDatabaseAssets(
  db: SqlExecutor, manifest: BackupManifest, name: 'chat_v2' | 'vfs' | 'mistakes',
  storage: StorageService, resolveFile: (relative: string) => string,
): void {
  if (manifest.snapshot_kind !== 'full') return;
  if (name === 'mistakes') {
    // Validate the frozen copy before publication or cutover. The snapshot already
    // contains the records and their settings, even without the owning plugin or SDK.
    verifyManagedDataSnapshot(db);
  }
  const references = databaseAssetReferences(name, (sql, columns, visit) => {
    for (const row of db.iterate<Record<string, unknown>>(sql)) visit(Object.values(row).slice(0, columns));
  });
  if (!references.length) return;
  const assets = manifest.assets?.files.filter(asset => !asset.is_directory) ?? [];
  assertDatabaseAssetEvidence(references, [
    ...manifest.files,
    ...assets.map(asset => ({ path: asset.original_path, size: asset.size, sha256: asset.checksum ?? '' })),
  ], relative => {
    if (!manifest.files.some(file => file.path === relative && !file.database_id)) return false;
    const workspace = storage.openFile(resolveFile(relative), { profile: { readonly: true }, mustExist: true });
    try {
      return workspaceDatabaseMatches(relative, (sql, columns, visit) => {
        for (const row of workspace.iterate<Record<string, unknown>>(sql)) visit(Object.values(row).slice(0, columns));
      });
    } finally { storage.close(workspace); }
  });
}

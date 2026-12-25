import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { Connection } from '../../../platform/storage/connection.ts';
import type { BackupManifest } from '../src/manifest.ts';
import { CLOUD_CONFIG_SSOT_SETTING_KEY } from '../src/portable-settings.ts';
import type { BackupLocale } from '../src/progress-messages.ts';

export class ManagedRestoreReviewRequired extends Error {
  constructor(locale: BackupLocale) {
    super('[E_MANAGED_RESTORE_REVIEW_REQUIRED] ' + (locale === 'en-US'
      ? 'Restore stopped before switching databases. Review the current plugin data, selected backup and recovery copy before trying again.'
      : '已在切换数据库前停止恢复。请重新核对本机插件记录、所选备份与恢复前副本。'));
  }
}

interface LocalState {
  count: number;
  records: string;
  target: string;
}

export interface ManagedRestoreReview extends LocalState {
  id: string;
  source: string;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// No plugin value leaves the host. Track revisions, conflicts and deletions even
// when an edit does not change the number of keys in the database.
function inspect(file: string): LocalState | null {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return { count: 0, records: '', target: '' };
    if (!stat.isFile() || !stat.size) return null;
    const db = new Connection(file, {
      label: 'restore-local-review', profile: { readonly: true }, mustExist: true, createParentDirs: false,
    });
    try {
      db.exec('BEGIN');
      // When a local settings table is present, it must support ON CONFLICT(key)
      // (a single-column non-partial unique index on `key`). A broken settings table
      // fails closed rather than assuming the slot is safe to replace.
      const settings = db.pluck<string>("SELECT type FROM sqlite_master WHERE name = 'settings' COLLATE NOCASE");
      if (settings !== undefined) {
        if (settings !== 'table') return null;
        db.all('SELECT key, value FROM settings LIMIT 0');
        const uniqueKey = db.pluck<number>(`
          SELECT 1 FROM pragma_index_list('settings') AS idx
          JOIN pragma_index_info(idx.name) AS col
          WHERE idx."unique" = 1 AND idx.partial = 0
          GROUP BY idx.name
          HAVING COUNT(*) = 1 AND MAX(col.name) = 'key' COLLATE NOCASE
          LIMIT 1
        `);
        if (uniqueKey !== 1) return null;
      }
      const kind = db.pluck<string>(
        "SELECT type FROM sqlite_master WHERE name = '__managed_data' COLLATE NOCASE LIMIT 1",
      );
      if (kind === undefined) return { count: 0, records: '', target: '' };
      if (kind !== 'table') return null;
      const count = db.pluck<number>('SELECT COUNT(*) FROM __managed_data');
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
      const records = createHash('sha256');
      for (const row of db.iterate(
        'SELECT plugin, namespace, key, branches, count, size, retired FROM __managed_data ORDER BY plugin, namespace, key',
      )) records.update(JSON.stringify(row));
      if (!count) return { count, records: '', target: '' };
      if (settings !== 'table') return null;
      // These local settings only invalidate a previous selection. They never
      // prove cloud delivery or authorize a restore.
      const binding = db.all(
        "SELECT key, value FROM settings WHERE key IN (?, ?) OR key GLOB 'sync.managed_pilot.v1.*' ORDER BY key",
        [CLOUD_CONFIG_SSOT_SETTING_KEY, 'internal.sync.last_instance'],
      );
      return {
        count, records: records.digest('hex'),
        target: digest([file, String(stat.dev), String(stat.ino), binding]),
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Scoped to one desktop host. A newer preview replaces the previous decision. */
export class ManagedRestoreReviews {
  private latest: ManagedRestoreReview | undefined;

  invalidate(): void {
    this.latest = undefined;
  }

  preview(file: string, manifest: BackupManifest) {
    this.invalidate();
    const local = inspect(file);
    if (!local) return {};
    if (!local.count) return { managed_record_count: 0 };
    this.latest = { ...local, id: randomUUID(), source: digest(manifest) };
    return { managed_record_count: local.count, managed_review_id: this.latest.id };
  }

  take(id: string | null | undefined, locale: BackupLocale): ManagedRestoreReview | undefined {
    const review = this.latest;
    this.latest = undefined;
    if (id == null) return;
    if (!review || id !== review.id) throw new ManagedRestoreReviewRequired(locale);
    return review;
  }
}

export function assertLocalManagedRestoreSafe(
  file: string, manifest: BackupManifest, review: ManagedRestoreReview | undefined, locale: BackupLocale,
): void {
  const local = inspect(file);
  if (local && (review
    ? review.source === digest(manifest) && review.target === local.target
      && review.count === local.count && review.records === local.records
    : local.count === 0)) return;
  throw new ManagedRestoreReviewRequired(locale);
}

export function assertManagedRecoveryCopy(file: string, review: ManagedRestoreReview, locale: BackupLocale): void {
  const copy = inspect(file);
  if (!copy || copy.count !== review.count || copy.records !== review.records) {
    throw new ManagedRestoreReviewRequired(locale);
  }
}

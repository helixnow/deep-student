import type { SqlExecutor } from '../../../platform/storage/api.ts';

export function readCourseVersion(db: Pick<SqlExecutor, 'pluck'>): number | null | undefined {
  return db.pluck<number | null>('SELECT MAX(version) FROM refinery_schema_history');
}

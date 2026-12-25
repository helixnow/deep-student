import type { CoordinatedDatabaseName, StorageService } from '../../../platform/storage/api.ts';
import { readCourseVersion } from '../repository/course-version.ts';

type Versions = Readonly<Record<CoordinatedDatabaseName, number>>;

/**
 * Preflight an existing desktop course before runAll() or opening any writers.
 * Only the desktop openFile implementation gives registered paths independent
 * read-only handles. A successful migration report alone does not rule out a
 * newer database. Callers must keep the entire course read-only in that case.
 */
export function inspectDesktopCourse(
  storage: Pick<StorageService, 'openFile' | 'close' | 'pathOf'>,
  supported: Versions,
) {
  const newer = [];
  for (const database of ['vfs', 'mistakes', 'chat_v2', 'llm_usage'] as const) {
    const file = storage.openFile(storage.pathOf(database), {
      mustExist: true, createParentDirs: false, profile: { readonly: true },
    });
    try {
      const version = readCourseVersion(file);
      if (version == null || !Number.isSafeInteger(version) || version <= 0) {
        throw new Error(`无法确认 ${database} 的课程数据版本`);
      }
      if (version > supported[database]) newer.push({ database, version, supported: supported[database] });
    } finally {
      storage.close(file);
    }
  }
  if (newer.length === 0) return { mode: 'migrate' as const, newer, message: null };
  return {
    mode: 'read-only' as const, newer,
    message: '此课程已由更高版本保存。请只读查看，旧版写入可能丢失新功能的数据。请用新版继续编辑，或另行打开升级前的独立副本。副本不含升级后的更改。',
  };
}

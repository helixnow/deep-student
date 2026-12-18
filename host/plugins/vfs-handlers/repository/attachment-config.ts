/** handlers.rs vfs_get_attachment_content `img_` lookup: read-only questions/materials/blobs. Root-folder config is L13 `ctx.vfs.attachmentConfig`. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { Context } from '@deepseek-ai/cordis';
export function questionImagePaths(db: SqlExecutor, id: string, log: Context['logger']): Array<{ hash: string; relative: string }> {
  // 先精确匹配数组中的图片 ID，再查询 blob。相同前缀、文件名和已删除行不应挤掉目标。
  const rows = db.all<{ hash: string; relative: string | null }>(`
    WITH refs AS (
      SELECT images_json FROM questions WHERE deleted_at IS NULL AND instr(images_json, ?1) > 0
      UNION ALL
      SELECT images_json FROM qbank_materials WHERE deleted_at IS NULL AND instr(images_json, ?1) > 0
    )
    SELECT DISTINCT img.value ->> '$.hash' AS hash, b.relative_path AS relative
    FROM refs, json_each(CASE WHEN json_valid(images_json) THEN images_json ELSE '[]' END) img
    LEFT JOIN blobs b ON b.hash = CASE WHEN img.type = 'object' THEN img.value ->> '$.hash' END
    WHERE CASE WHEN img.type = 'object' THEN img.value ->> '$.id' END = ?1
      AND typeof(img.value ->> '$.hash') = 'text'`, [id]);
  return rows.flatMap(({ hash, relative }) => {
    if (relative !== null) return [{ hash, relative }];
    log.warn('[VFS::handlers] img_ blob not in DB: hash=%s', hash);
    return [];
  });
}

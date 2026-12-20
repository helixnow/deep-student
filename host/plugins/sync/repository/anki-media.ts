import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isUntrustedImportProtocolField, replaceApkgMedia, syncedAnkiMediaPath } from '../../anki/api.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';

export function mediaConflict(name: string): string {
  return `[E_SYNC_ANKI_MEDIA_CONFLICT] 卡片媒体同名但内容不同，无法确认归属，已保留两端文件。请先分别备份，再核对原卡包：${name}`;
}

function mediaName(raw: string): string | undefined {
  return syncedAnkiMediaPath(raw)?.slice('anki_media/'.length);
}

function imageList(raw: unknown): unknown[] {
  const data = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw;
  return Array.isArray(data) ? data : [];
}

/** Only an unacknowledged APKG insert may be changed before first publication.
 * An update of a previously shared card is never evidence of a second owner. */
export function apkgMedia(changes: readonly EngineChange[]) {
  const names = new Set<string>(), cards = new Set<string>();
  for (const row of changes) {
    if (row.table_name !== 'anki_cards' || row.operation === 'Delete'
      || !isJsonObject(row.data) || row.data.source_type !== 'apkg_import') continue;
    for (const raw of imageList(row.data.images_json)) {
      const name = typeof raw === 'string' ? mediaName(raw) : undefined;
      if (!name) continue;
      names.add(name);
      if (row.operation === 'Insert') cards.add(row.record_id);
    }
  }
  return { names, cards };
}

interface Card {
  front: string;
  back: string;
  text: string | null;
  extra_fields_json: string | null;
}

/** Called again inside the write transaction, after all copies have reached disk.
 * Keep both published and soft-deleted owners in the ownership check. */
export function rebindPendingApkgMedia(
  db: SqlExecutor, cards: ReadonlySet<string>, aliases: ReadonlyMap<string, string>, apply: boolean,
): void {
  const targets = new Set(aliases.values());
  const owners = new Set<string>();
  const rows = db.all<{ id: string; images_json: string }>(
    "SELECT id, images_json FROM anki_cards WHERE images_json IS NOT NULL AND images_json NOT IN ('', '[]')",
  );
  for (const row of rows) {
    const replacements = new Map<string, string>();
    let recovered: string | undefined;
    const images = imageList(row.images_json).map(raw => {
      if (typeof raw !== 'string') return raw;
      const name = mediaName(raw);
      if (!name) return raw;
      const replacement = aliases.get(name);
      if (!replacement) {
        // A crash may leave both names on disk after this card already moved.
        if (cards.has(row.id) && targets.has(name)) { recovered = name; owners.add(name); }
        return raw;
      }
      replacements.set(name, replacement);
      owners.add(replacement);
      return raw.trim().slice(0, -name.length) + replacement;
    });
    if (!replacements.size && !recovered) continue;
    const card = cards.has(row.id) && db.get<Card>(`
      SELECT c.front,c.back,c.text,c.extra_fields_json FROM anki_cards c
        JOIN document_tasks t ON t.id=c.task_id AND t.document_id=c.source_id
       WHERE c.id=?1 AND c.source_type='apkg_import'
         AND EXISTS (SELECT 1 FROM __change_log WHERE table_name='anki_cards' AND record_id=?1
                     AND operation='INSERT' AND sync_version=0)
         AND NOT EXISTS (SELECT 1 FROM __change_log WHERE table_name='anki_cards' AND record_id=?1 AND sync_version>0)
    `, [row.id]);
    if (!card) throw new Error(mediaConflict(recovered ?? [...replacements.keys()][0]!));
    if (!apply || !replacements.size) continue;
    let extra = card.extra_fields_json;
    if (extra) {
      const fields = JSON.parse(extra);
      if (!isJsonObject(fields)) throw new Error(mediaConflict([...replacements.keys()][0]!));
      for (const [name, value] of Object.entries(fields)) {
        if (typeof value === 'string' && !isUntrustedImportProtocolField(name) && name !== 'AnkiModelName') {
          fields[name] = replaceApkgMedia(value, replacements);
        }
      }
      extra = JSON.stringify(fields);
    }
    db.run('UPDATE anki_cards SET images_json=?1,front=?2,back=?3,text=?4,extra_fields_json=?5 WHERE id=?6', [
      JSON.stringify(images), replaceApkgMedia(card.front, replacements), replaceApkgMedia(card.back, replacements),
      card.text === null ? null : replaceApkgMedia(card.text, replacements), extra, row.id,
    ]);
  }
  for (const [name, target] of aliases) if (!owners.has(target)) throw new Error(mediaConflict(name));
}

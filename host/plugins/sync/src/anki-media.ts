import { join } from '../../../platform/util/path.ts';
import { ANKI_MEDIA_MAX_BYTES, distinctAnkiMediaName, syncedAnkiMediaPath } from '../../anki/api.ts';
import { calculateFileHash, type CloudStorage } from '../../sync-providers/api.ts';
import { mediaConflict, apkgMedia, rebindPendingApkgMedia } from '../repository/anki-media.ts';
import { fs } from './local-runtime.ts';
import { sanitizeAssetKey, sanitizeAssetKeySegments } from './asset-filenames.ts';
import { downloadAssetsManifest } from './asset-manifest.ts';
import type { SyncPassOptions } from './record-progress.ts';
import type { EngineChange } from './change-payload.ts';

/** Run under the target lease, before incoming rows can claim the same name.
 * Never change the meaning of an existing cloud key. */
export async function separatePendingApkgMedia(
  storage: CloudStorage, options: SyncPassOptions, changes: readonly EngineChange[], checkTarget?: () => void,
): Promise<boolean> {
  const { cards, names } = apkgMedia(changes);
  if (!names.size) return false;
  const directory = join(options.localStorage.locations.activeDir, 'anki_media');
  // An incoming card is checked before applying its row. A fresh device has
  // no local names yet and can obtain the originals in the normal file pass.
  if (!checkTarget && ![...names].some(name => fs.existsSync(join(directory, name)))) return false;
  if (!fs.existsSync(directory) || fs.lstatSync(directory).isSymbolicLink()) throw new Error(mediaConflict([...names][0]!));
  const cloud = await downloadAssetsManifest(storage, options);
  const media = new Map([...cloud.entries].filter(([key]) => key.startsWith('active/anki_media/'))
    .map(([key, entry]) => [sanitizeAssetKey(key), entry]));
  const aliases = new Map<string, string>();
  const moves: { source: string; target: string; sha256: string; name: string }[] = [];
  const recovering = checkTarget && [...names].some(name => /^ds-[a-f0-9]{64}\./.test(name));
  const key = (name: string) => sanitizeAssetKeySegments('active', 'anki_media', [name]);
  if (checkTarget) for (const name of names) {
    const path = join(directory, name);
    if (!fs.existsSync(path) || !fs.lstatSync(path).isFile()) throw new Error(mediaConflict(name));
  }
  for (const name of recovering ? fs.readdirSync(directory) : names) {
    if (!names.has(name) && !syncedAnkiMediaPath(name)) continue;
    const remote = media.get(key(name));
    if (!remote) continue;
    const source = join(directory, name);
    if (!checkTarget && !fs.existsSync(source)) continue;
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || !stat.size || stat.size > ANKI_MEDIA_MAX_BYTES) {
      if (names.has(name)) throw new Error(mediaConflict(name));
      continue;
    }
    const sha256 = await calculateFileHash(source);
    if (remote.sha256 === sha256) continue;
    const replacement = distinctAnkiMediaName(name, sha256);
    if (!names.has(name) && !names.has(replacement)) continue;
    const occupied = media.get(key(replacement));
    if (name === replacement || (occupied && occupied.sha256 !== sha256)) throw new Error(mediaConflict(name));
    aliases.set(name, replacement);
    moves.push({ source, target: join(directory, replacement), sha256, name });
  }
  if (!moves.length) return false;
  if (!checkTarget) throw new Error(mediaConflict(moves[0]!.name));
  const db = options.localStorage.database('mistakes');
  rebindPendingApkgMedia(db, cards, aliases, false);
  for (const { source, target, sha256, name } of moves) {
    if (!fs.existsSync(target)) await fs.copyFileDurably(source, target);
    if (!fs.lstatSync(target).isFile() || await calculateFileHash(target) !== sha256) throw new Error(mediaConflict(name));
  }
  checkTarget();
  options.assertLeaseHealthy?.();
  if (options.isCancelled()) throw new Error('同步已取消');
  db.transaction(tx => rebindPendingApkgMedia(tx, cards, aliases, true), { behavior: 'immediate' });
  // Move the original only after its durable copy and every reference are safe.
  // If interrupted here, the next pass recognizes the pending copy by its digest.
  for (const { source, target, sha256, name } of moves) {
    if (!fs.lstatSync(source).isFile() || await calculateFileHash(source) !== sha256
      || !fs.lstatSync(target).isFile() || await calculateFileHash(target) !== sha256) throw new Error(mediaConflict(name));
    await fs.rename(source, target);
  }
  return true;
}

/** Test fixture for the VFS portion of a 0.20.26 offline export. Native Node
 * runs the same host serializer as the desktop without Playwright transforms. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createStorageService } from '../../host/platform/storage/service.ts';
import { setLocalRuntime } from '../../host/plugins/sync/src/local-runtime.ts';
import { nodeLocalRuntime } from '../../host/plugins/sync/src/local-runtime.node.ts';
import { collectLocalManifest, writeSyncExportData } from '../../host/plugins/sync/src/transfer-commands.ts';

const [, , baseDir, deviceId] = process.argv;
if (!baseDir || !deviceId) throw new Error('A test directory and a device ID are required');
const storage = createStorageService({ baseDir, dataLocalDir: baseDir });
setLocalRuntime(nodeLocalRuntime);
try {
  const file = storage.pathOf('vfs');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, readFileSync(0), { flag: 'wx' });
  const { manifest, changes } = collectLocalManifest(storage, deviceId, true);
  writeSyncExportData(join(baseDir, 'legacy.json'), {
    manifest, pending_changes: changes, exported_at: manifest.created_at,
  }, 'wx');
} finally {
  storage.shutdown();
  setLocalRuntime(null);
}

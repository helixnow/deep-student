/**
 * 移动端入口：同步本地文件端口由 `host/platform/files/mobile-local-runtime.ts` 提供（内存树 +
 * OPFS 后台水合 + 异步回写），快照备份、资产树扫描与导出/导入的文件读写可用；
 * 云服务传输与 SQLite 指令与桌面一致。
 */
import { mobileLocalRuntime } from '../../platform/files/mobile-local-runtime.ts';
import { createSyncPlugin } from './src/plugin.ts';

export type { SyncPluginOptions } from './src/plugin.ts';

export default createSyncPlugin({
  platforms: ['mobile'],
  localRuntime(ctx) {
    const files = mobileLocalRuntime(ctx).sync;
    const sqlite = ctx.sqliteRuntime;
    return {
      ...files,
      existsSync: path => files.existsSync(path) || (typeof path === 'string' && sqlite.exists(path)),
      readFileSync: path => typeof path === 'string' && sqlite.exists(path) ? sqlite.exportFile(path) : files.readFileSync(path),
      inspectSqliteSnapshot(path, inspect) {
        if (!sqlite.importTemporaryDb) throw new Error('SQLite temporary database import unavailable');
        const temporary = `${ctx.storage.locations.baseDir}/sync-validation-${globalThis.crypto.randomUUID()}.db`;
        // importTemporaryDb refuses collisions and cleans up incomplete writes.
        // Only dispose a file this check actually created.
        sqlite.importTemporaryDb(temporary, files.readFileSync(path));
        try { inspect(temporary); }
        finally { sqlite.unlink(temporary); }
      },
    };
  },
});

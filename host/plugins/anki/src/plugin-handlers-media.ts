/**
 * 媒体、APKG 导入、AnkiConnect 连接与牌组命令。
 */
import { hostPath as path } from '../../../platform/util/path.ts';
import { CommandError, type CommandHandler } from '../../../kernel/api.ts';
import type {} from '../../../platform/paths/api.ts';
import {
  commandError,
  ioErrorText,
  readAnkiMediaIn,
  validateApkgPath,
  writeJsonToTemp,
  JsonWriteError,
} from './files.ts';
import { MAX_APKG_ARCHIVE_BYTES } from './apkg-import-types.ts';
import { ApkgImporterService } from './apkg-importer.ts';
import { requireFsrsTransactionOwner } from './fsrs-owner.ts';
import type { NativeCompression } from '../../../platform/native/api.ts';
import { serializeApkgImportResult } from './apkg-types.ts';
import { localStamp } from './time.ts';
import { ankiLocalRuntime } from './local-runtime.ts';
import * as ankiConnect from './anki-connect.ts';

import { ankiMediaDirectory, type AnkiPluginRuntime } from './plugin-runtime.ts';
import {
  isAppErrorValue,
  messages,
  throwApp,
  validationFailure,
} from './plugin-runtime.ts';

export function createMediaHandlers(rt: AnkiPluginRuntime): Record<string, CommandHandler> {
  const { ctx, db } = rt;
  // A second import must not reuse a file until its creator has either
  // committed the database transaction or rolled the file back.
  let libraryImport = Promise.resolve();
  return {
      // ---------------------------------------------------------------- 媒体与文件
      read_anki_media: async (args) => {
        const { path: target } = args as { path: string };
        const mediaRoot = ankiMediaDirectory(ctx);
        try {
          await ankiLocalRuntime().readyForMedia?.();
          return await readAnkiMediaIn(mediaRoot, target);
        } catch (error) {
          if (isAppErrorValue(error)) throw new CommandError(error);
          throw new CommandError(
            commandError('Unknown', `读取卡片媒体任务失败: ${messages(error)}`, 'apkg_import_join_failed'),
          );
        }
      },

      import_apkg_to_library: async (args) => {
        const { path: rawPath } = args as { path: string };
        const mediaDir = ankiMediaDirectory(ctx);
        let result: ReturnType<ApkgImporterService['importPath']>;
        const previous = libraryImport;
        let release!: () => void;
        libraryImport = new Promise<void>(resolve => { release = resolve; });
        await previous;
        try {
          // Rust `apkg_import.rs` 先校验路径，失败仍走命令错误转换；不能把
          // AppError 裸抛到内核（会被当作 handler panic，前端 Promise 不 settle）。
          if (mediaDir !== ankiMediaDirectory(ctx)) {
            throw commandError('Validation', '数据目录已经切换，请重新选择导入文件', 'apkg_invalid_input');
          }
          const readPicked = ankiLocalRuntime().readPickedArchive;
          const service = new ApkgImporterService({
            db: db(),
            openDatabase: (filePath) => ctx.storage.openFile(filePath),
            closeDatabase: (handle) => ctx.storage.close(handle),
            tempDir: ctx.paths.os.temp,
            mediaDir,
            renameConflictingMedia: true,
            fsrsOwner: requireFsrsTransactionOwner(ctx),
            compression: (ctx.get('nativeCompression') as NativeCompression | undefined) ?? null,
            logger: ctx.logger,
          });
          service.withReviewEnqueue().withDeduplicateExisting();
          const isMobileStagedPath = (prefix: string): boolean => {
            if (!rawPath.startsWith(prefix)) return false;
            const rel = rawPath.slice(prefix.length);
            return rel.length > 0 && !rel.split('/').includes('..');
          };
          if (
            readPicked
            && (
              isMobileStagedPath(ctx.app.dataDir + '/tmp/dialog-picks/')
              || isMobileStagedPath(ctx.app.dataDir + '/tmp_apkg_import/')
            )
          ) {
            result = await service.importBytesAsync(await readPicked(rawPath, MAX_APKG_ARCHIVE_BYTES), path.basename(rawPath));
          } else {
            result = await service.importPathAsync(await validateApkgPath(rawPath), null);
          }
        } catch (error) {
          if (isAppErrorValue(error)) throw new CommandError(error);
          throw new CommandError(
            commandError(
              'Unknown',
              `APKG 导入任务执行失败: ${messages(error)}`,
              'apkg_import_join_failed',
            ),
          );
        } finally {
          release();
        }

        if (result.importedCards > 0) {
          try {
            ctx.backendEvents.emit('fsrs://changed', {
              source: 'user',
              action: 'import',
              documentId: result.documentId,
              entityIds: result.cardIds,
            });
          } catch (error) {
            ctx.logger.warn(`[apkg_import] Failed to emit fsrs://changed after import: ${messages(error)}`);
          }
        }
        return serializeApkgImportResult(result);
      },

      save_json_file: async (args) => {
        const { content, suggestedName } = args as { content: string; suggestedName: string };
        try {
          return await writeJsonToTemp(ctx.paths.os.temp, content, suggestedName);
        } catch (error) {
          if (error instanceof JsonWriteError) throwApp('Validation', error.message);
          throwApp('Validation', `写入文件失败: ${ioErrorText(error)}`);
        }
      },

      save_template_debug_data: async (args) => {
        const { debugData } = args as { debugData: unknown };
        const debugDir = path.join(ctx.paths.appDataDir, 'template_debug');
        try {
          await ankiLocalRuntime().mkdirpAsync(debugDir);
        } catch (error) {
          throwApp('FileSystem', `创建调试目录失败: ${ioErrorText(error)}`);
        }
        const filePath = path.join(debugDir, `template_debug_${localStamp()}.json`);
        const pretty = JSON.stringify(debugData, null, 2);
        try {
          await ankiLocalRuntime().writeFile(filePath, pretty);
        } catch (error) {
          throwApp('FileSystem', `写入调试文件失败: ${ioErrorText(error)}`);
        }
        return filePath;
      },

      // ---------------------------------------------------------------- AnkiConnect
      check_anki_connect_status: async () => {
        try {
          return await ankiConnect.checkAnkiConnectAvailability(ctx.logger);
        } catch (error) {
          validationFailure(messages(error));
        }
      },

      check_anki_connect_availability: async () => {
        try {
          return await ankiConnect.checkAnkiConnectAvailability(ctx.logger);
        } catch (error) {
          throw new CommandError(messages(error));
        }
      },

      anki_get_deck_names: async () => {
        try {
          return await ankiConnect.getDeckNames();
        } catch (error) {
          validationFailure(messages(error));
        }
      },

      get_anki_deck_names: async () => {
        try {
          return await ankiConnect.getDeckNames();
        } catch (error) {
          validationFailure(messages(error));
        }
      },

      get_anki_model_names: async () => {
        try {
          return await ankiConnect.getModelNames();
        } catch (error) {
          validationFailure(messages(error));
        }
      },

      create_anki_deck: async (args) => {
        const { deckName } = args as { deckName: string };
        try {
          await ankiConnect.createDeckIfNotExists(deckName);
        } catch (error) {
          validationFailure(messages(error));
        }
        return null;
      },

      import_anki_package: async (args) => {
        const { path: apkgPath, deleteAfter } = args as { path: string; deleteAfter?: boolean | null };
        let imported: boolean;
        try {
          imported = await ankiConnect.importApkg(apkgPath, ctx.logger);
        } catch (error) {
          validationFailure(messages(error));
        }
        if (imported && (deleteAfter ?? false)) {
          try {
            await ankiLocalRuntime().removeAsync(apkgPath);
          } catch (error) {
            ctx.logger.warn(`[import_anki_package] 导入成功但删除 APKG 失败 (${apkgPath}): ${ioErrorText(error)}`);
          }
        }
        return imported;
      },

  };
}

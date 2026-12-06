/**
 * Anki 制卡命令
 *
 * 仅注册有真实实现的命令。历史上 8 条无监听的 anki.* 幽灵命令
 * （generate-smart/regenerate/sync/export/batch-mode/accept-all/reset/settings）
 * 已于 2026-07-20 连同文案一并删除，勿再加 TODO stub。
 */

import i18next from 'i18next';
import { UploadSimple } from '@phosphor-icons/react';
import { open as dialogOpen } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { getErrorMessage } from '@/utils/errorUtils';
import { usesAndroidSaf } from '@/utils/fileManager';
import type { Command } from '../registry/types';

/** 后端 import_apkg_to_library 返回结构（字段与 Rust ApkgImportResult serde 输出一致） */
interface ApkgImportResult {
  documentId: string;
  importedCards: number;
  importedTemplates: number;
  mediaSkipped: number;
  mediaImported: number;
  warnings?: string[];
  /** 导入即加入复习（FSRS）的统计；旧后端缺省 */
  reviewEnqueue?: { enqueued: number; withHistory: number; suspended: number };
}

/** Helper: get localized keywords array for a given command key */
const kw = (key: string): string[] =>
  i18next.t(`command_palette:keywords.${key}`, { returnObjects: true, defaultValue: [] }) as string[];

export const ankiCommands: Command[] = [
  {
    id: 'anki.import-apkg',
    get name() { return i18next.t('command_palette:commands.anki.import-apkg', 'Import Anki Deck (.apkg)'); },
    get description() { return i18next.t('command_palette:descriptions.anki.import-apkg', 'Choose a local .apkg file and import it into the card library'); },
    category: 'anki',
    icon: UploadSimple,
    get keywords() { return kw('anki.import-apkg'); },
    priority: 90,
    execute: async (deps) => {
      try {
        const selected = await dialogOpen({
          multiple: false,
          filters: [
            {
              name: 'Anki Deck',
              extensions: usesAndroidSaf() ? ['apkg', 'application/octet-stream', 'application/zip'] : ['apkg'],
            },
          ],
          title: i18next.t('command_palette:commands.anki.import-apkg', 'Import Anki Deck (.apkg)'),
        });
        // 用户取消选择时静默返回
        if (!selected || Array.isArray(selected)) return;

        const result = await invoke<ApkgImportResult>('import_apkg_to_library', { path: selected });
        try {
          const { requestFlashcardsDueRefresh, useFlashcardsLibraryStore } = await import('@/features/flashcards');
          requestFlashcardsDueRefresh();
          const libraryState = useFlashcardsLibraryStore.getState();
          if (libraryState.items.length > 0 || libraryState.total > 0) {
            void libraryState.refresh();
          }
        } catch {
          // 刷新通知失败不影响导入成功回执
        }
        const queued = result.reviewEnqueue?.enqueued ?? 0;
        deps.showNotification(
          'success',
          queued > 0
            ? i18next.t('command_palette:notifications.apkg_import_success_queued', {
                cards: result.importedCards,
                queued,
                defaultValue: 'Anki deck imported: {{cards}} cards, {{queued}} added to review',
              })
            : i18next.t('command_palette:notifications.apkg_import_success', {
                cards: result.importedCards,
                defaultValue: 'Anki deck imported: {{cards}} cards',
              }),
        );
      } catch (error: unknown) {
        deps.showNotification(
          'error',
          i18next.t('command_palette:notifications.apkg_import_failed', {
            error: getErrorMessage(error),
            defaultValue: 'Failed to import Anki deck: {{error}}',
          }),
        );
      }
    },
  },
];

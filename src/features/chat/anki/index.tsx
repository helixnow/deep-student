/**
 * Chat V2 - Anki 模块
 *
 * 提供 Anki 卡片管理相关的功能和组件
 * 已集成 CardForge 2.0 真实 API
 *
 * 当前生产工具链由 ChatAnki skill 与 builtin-chatanki_* 工具统一提供。
 * 本模块仅保留卡片管理与预览组件，不负责向 LLM 注册工具。
 */

import React, { useState } from 'react';
import { CaretDown, CaretUp } from '@phosphor-icons/react';
import { ClozeText } from '../plugins/blocks/components/AnkiClozeText';
import { DsButton } from '@/components/ui/DsButton';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { getErrorMessage } from '@/utils/errorUtils';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { save as dialogSave } from '@tauri-apps/plugin-dialog';
import type { AnkiCard, AnkiGenerationOptions, CustomAnkiTemplate } from '@/types';
import {
  ankiApiAdapter,
  type SaveAnkiCardIdMapping,
} from '@/services/ankiApiAdapter';
import { ankiConnectClient } from '@/services/ankiConnectClient';
import {
  filterExportableCards,
  validateCardsForExport,
} from '@/components/anki/cardforge';
import { Card3DPreview } from '@/components/Card3DPreview';

// ============================================================================
// 类型定义
// ============================================================================

export type AnkiCardStackPreviewStatus =
  | 'idle'
  | 'saving'
  | 'exporting'
  | 'syncing'
  | 'success'
  | 'error'
  | 'cancelled'
  | 'stored'
  | 'parsing'
  | 'ready';

// ============================================================================
// Anki 卡片操作函数
// ============================================================================

interface AnkiActionContext {
  documentId?: string;
  templateId?: string;
  messageStableId?: string;
  blockId?: string;
  businessSessionId?: string;
  options?: AnkiGenerationOptions;
}

interface AnkiActionParams {
  cards: AnkiCard[];
  context?: AnkiActionContext;
}

type AnkiSyncWarning =
  | {
      code: 'anki_sync_partial';
      details: {
        total: number;
        added: number;
        failed: number;
        duplicates?: number;
      };
    }
  | {
      code: 'anki_sync_all_duplicates';
      details: {
        total: number;
        duplicates: number;
      };
    };

/** 后端 add_cards_to_anki_connect 返回的同步明细报告（serde camelCase） */
interface AnkiSyncReport {
  noteIds: Array<number | null>;
  added: number;
  duplicates: number;
  failed: number;
  createdModels: string[];
  /** 同步过程中的非致命告警（F18：同名 note_type 冲突等） */
  warnings?: string[];
  modelErrors?: Array<{ model: string; error: string }>;
}

type AnkiSaveWarning =
  | {
      code: 'anki_save_partial';
      details: {
        saved: number;
        duplicated: number;
        skipped: number;
        failed: number;
      };
    }
  | {
      code: 'anki_save_all_skipped';
      details: {
        skipped: number;
        duplicated: number;
      };
    };

/**
 * 保存卡片到本地库
 *
 * 使用诚实语义响应：区分新插入 / 已存在更新 / 跳过 / 失败。
 */
export async function saveCardsToLibrary(
  params: AnkiActionParams
): Promise<{
  success: boolean;
  savedCount: number;
  savedIds?: string[];
  cardIdMappings?: SaveAnkiCardIdMapping[];
  duplicatedIds?: string[];
  skippedIds?: string[];
  failed?: Array<{ id: string; error: string }>;
  taskId?: string;
  warning?: AnkiSaveWarning;
  error?: string;
  skippedErrorCards?: number;
}> {
  const { cards, context } = params;

  if (cards.length === 0) {
    return { success: true, savedCount: 0, cardIdMappings: [] };
  }

  const inputIndices: number[] = [];
  const savableCards = cards.filter((card, index) => {
    const row = card as { is_error_card?: unknown; isErrorCard?: unknown };
    if (row.is_error_card === true || row.isErrorCard === true) return false;
    inputIndices.push(index);
    return true;
  });
  const errorCardCount = cards.length - savableCards.length;
  if (errorCardCount > 0) {
    console.warn(`[anki] saveCardsToLibrary: ${errorCardCount} error cards skipped`);
  }
  if (savableCards.length === 0) {
    return {
      success: false,
      savedCount: 0,
      skippedErrorCards: errorCardCount,
      error: 'all cards are diagnostic error cards',
    };
  }

  try {
    const rawOptions = context?.options;
    const normalizedOptions = rawOptions
      ? {
          ...rawOptions,
          deck_name:
            typeof rawOptions.deck_name === 'string' && rawOptions.deck_name.trim()
              ? rawOptions.deck_name.trim()
              : 'Default',
          note_type:
            typeof rawOptions.note_type === 'string' && rawOptions.note_type.trim()
              ? rawOptions.note_type.trim()
              : 'Basic',
          enable_images:
            typeof rawOptions.enable_images === 'boolean' ? rawOptions.enable_images : false,
          max_cards_per_mistake:
            typeof rawOptions.max_cards_per_mistake === 'number'
            && Number.isInteger(rawOptions.max_cards_per_mistake)
            && rawOptions.max_cards_per_mistake > 0
              ? rawOptions.max_cards_per_mistake
              : 3,
        }
      : undefined;

    const result = await ankiApiAdapter.saveAnkiCards({
      cards: savableCards,
      documentId: context?.documentId ?? null,
      businessSessionId: context?.businessSessionId ?? null,
      messageStableId: context?.messageStableId ?? null,
      blockId: context?.blockId ?? null,
      templateId: context?.templateId ?? null,
      options: normalizedOptions,
    });

    const savedIds = result.savedIds ?? [];
    // Host indices refer to the filtered request. Callers still hold the original batch.
    const cardIdMappings = (result.cardIdMappings ?? []).flatMap((mapping) => {
      const inputIndex = inputIndices[mapping.inputIndex];
      return inputIndex === undefined ? [] : [{ ...mapping, inputIndex }];
    });
    const duplicatedIds = result.duplicatedIds ?? [];
    const skippedIds = result.skippedIds ?? [];
    const failed = result.failed ?? [];
    const savedCount = savedIds.length;
    const hasProgress =
      savedCount > 0 || duplicatedIds.length > 0 || (skippedIds.length > 0 && failed.length === 0);

    if (!hasProgress) {
      const failDetail = failed
        .map((f) => `${f.id}: ${f.error}`)
        .join('; ');
      console.error('[anki] saveCardsToLibrary error: no cards saved', { failed });
      return {
        success: false,
        savedCount: 0,
        savedIds,
        cardIdMappings,
        duplicatedIds,
        skippedIds,
        failed,
        taskId: result.taskId,
        error: failDetail || 'savedIds empty',
      };
    }

    let warning: AnkiSaveWarning | undefined;
    if (failed.length > 0 || (skippedIds.length > 0 && savedCount > 0)) {
      warning = {
        code: 'anki_save_partial',
        details: {
          saved: savedCount,
          duplicated: duplicatedIds.length,
          skipped: skippedIds.length,
          failed: failed.length,
        },
      };
    } else if (savedCount === 0 && (skippedIds.length > 0 || duplicatedIds.length > 0)) {
      warning = {
        code: 'anki_save_all_skipped',
        details: {
          skipped: skippedIds.length,
          duplicated: duplicatedIds.length,
        },
      };
    }

    console.log('[anki] saveCardsToLibrary success:', {
      saved: savedCount,
      duplicated: duplicatedIds.length,
      skipped: skippedIds.length,
      failed: failed.length,
      skippedErrorCards: errorCardCount,
    });

    return {
      success: true,
      savedCount,
      savedIds,
      cardIdMappings,
      duplicatedIds,
      skippedIds,
      failed,
      taskId: result.taskId,
      warning,
      ...(errorCardCount > 0 ? { skippedErrorCards: errorCardCount } : {}),
    };
  } catch (error: unknown) {
    console.error('[anki] saveCardsToLibrary error:', error);
    const message = error instanceof Error ? error.message : String(error ?? 'unknown error');
    return {
      success: false,
      savedCount: 0,
      error: message,
      ...(errorCardCount > 0 ? { skippedErrorCards: errorCardCount } : {}),
    };
  }
}

/**
 * APKG 导出完成后的 AnkiConnect 自动导入（设置驱动的后置副作用）：
 * - anki_connect_enabled 且 anki_connect_auto_import_enabled 时调用 importPackage
 * - 导入成功且 anki_connect_delete_apkg_after_import 时由后端删除 APKG 文件
 * - 导入失败且 anki_connect_open_folder_on_failure 时在文件管理器中定位该文件
 */
async function autoImportApkgIfEnabled(filePath: string): Promise<void> {
  let settings: Awaited<ReturnType<typeof ankiConnectClient.loadSettings>>;
  try {
    settings = await ankiConnectClient.loadSettings();
  } catch (error) {
    console.warn('[anki] autoImportApkg: load settings failed', error);
    return;
  }
  if (!settings.anki_connect_enabled || !settings.anki_connect_auto_import_enabled) return;
  try {
    const ok = await ankiConnectClient.importPackage(filePath, {
      deleteAfter: settings.anki_connect_delete_apkg_after_import,
    });
    if (!ok) throw new Error('AnkiConnect importPackage returned false');
    console.log('[anki] autoImportApkg success:', filePath);
  } catch (error) {
    console.error('[anki] autoImportApkg error:', error);
    if (settings.anki_connect_open_folder_on_failure) {
      try {
        const { revealFileOrOpen } = await import('@/utils/systemFileOpener');
        await revealFileOrOpen(filePath);
      } catch (revealError) {
        console.warn('[anki] autoImportApkg: reveal folder failed', revealError);
      }
    }
  }
}

/**
 * 导出卡片为 APKG 文件
 *
 * 直接调用后端 export_multi_template_apkg 命令；导出前经
 * CardForge exportNormalize 的 validateCardsForExport 统一校验，
 * error 级问题卡（错误卡/空卡）被排除出导出集合。
 */
/** 解析后端 APKG 导出响应（F16）：兼容旧的纯路径字符串与新的 { path, report }。 */
function parseApkgExportResponse(raw: unknown): { path: string; missingMedia: string[] } {
  if (typeof raw === 'string') {
    return { path: raw, missingMedia: [] };
  }
  if (raw && typeof raw === 'object') {
    const row = raw as Record<string, unknown>;
    const pathValue = row.path ?? row.filePath;
    const report = row.report && typeof row.report === 'object'
      ? (row.report as Record<string, unknown>)
      : undefined;
    const missingRaw = report?.missingMedia ?? report?.missing_media;
    const missingMedia = Array.isArray(missingRaw)
      ? missingRaw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    if (typeof pathValue === 'string' && pathValue.trim()) {
      return { path: pathValue, missingMedia };
    }
  }
  return { path: '', missingMedia: [] };
}

export async function exportCardsAsApkg(
  params: AnkiActionParams & { deckName?: string; noteType?: string }
): Promise<{
  success: boolean;
  filePath?: string;
  error?: string;
  cancelled?: boolean;
  skippedErrorCards?: number;
  /** 引用了但磁盘缺失、未能打包进 APKG 的媒体文件（F16） */
  missingMedia?: string[];
}> {
  const { cards, context } = params;
  const deckName =
    typeof params.deckName === 'string' && params.deckName.trim()
      ? params.deckName.trim()
      : context?.options?.deck_name || 'Default';

  if (cards.length === 0) {
    return { success: false };
  }

  try {
    // 多模板导出：直接调用后端 export_multi_template_apkg
    // 每张卡片保留自己的 template_id，后端会按卡片分组加载对应模板
    // 导出前校验（与 CardAgent.exportCards 同一套 exportNormalize 规则）：
    // error 级问题卡（错误卡/全空卡）排除出导出集合，warning 仅记录
    const validation = validateCardsForExport(cards);
    const errorCardCount = cards.length - validation.exportableCount;
    const cardsForExport = filterExportableCards(cards, validation)
      .map(card => ({
        front: card.front ?? card.fields?.Front ?? '',
        back: card.back ?? card.fields?.Back ?? '',
        text: card.text ?? null,
        tags: card.tags ?? [],
        images: card.images ?? [],
        id: card.id ?? '',
        task_id: card.task_id ?? '',
        is_error_card: false,
        error_content: null,
        created_at: card.created_at ?? new Date().toISOString(),
        updated_at: card.updated_at ?? new Date().toISOString(),
        extra_fields: card.extra_fields ?? card.fields ?? {},
        template_id: card.template_id ?? context?.templateId ?? null,
      }));

    if (errorCardCount > 0) {
      console.warn(`[anki] exportCardsAsApkg: ${errorCardCount} error cards skipped`);
    }

    if (cardsForExport.length === 0) {
      return { success: false, skippedErrorCards: errorCardCount };
    }

    const sanitizedDeckName = deckName.replace(/[\\/:*?"<>|]/g, '_').trim() || 'anki-export';
    const selectedPath = await dialogSave({
      defaultPath: `${sanitizedDeckName}.apkg`,
      filters: [{ name: 'APKG', extensions: ['apkg'] }],
    });

    if (!selectedPath) {
      return { success: false, cancelled: true };
    }

    // 直接调用后端多模板导出命令
    // 后端按每张卡片的 template_id 分组，创建独立 Anki model，
    // 每个 model 有各自的字段列表、HTML/CSS card template
    const rawResult = await invoke<unknown>('export_multi_template_apkg', {
      cards: cardsForExport,
      deckName,
      outputPath: selectedPath,
    });
    const { path: filePath, missingMedia } = parseApkgExportResponse(rawResult);

    if (filePath) {
      if (readShellPlatform()?.kind === 'mobile') {
        const result = await invoke<{ method: string } | null>('mobile_export_picked_document', { path: filePath });
        if (!result) return { success: false, cancelled: true };
      }
      console.log('[anki] exportCardsAsApkg success:', filePath);
      if (missingMedia.length > 0) {
        console.warn(
          `[anki] exportCardsAsApkg: ${missingMedia.length} media files missing from package`,
          missingMedia,
        );
      }
      // 后置副作用：不阻塞导出结果返回
      void autoImportApkgIfEnabled(filePath);
      return {
        success: true,
        filePath,
        skippedErrorCards: errorCardCount,
        ...(missingMedia.length > 0 ? { missingMedia } : {}),
      };
    } else {
      console.error('[anki] exportCardsAsApkg: no file path returned');
      return { success: false };
    }
  } catch (error: unknown) {
    console.error('[anki] exportCardsAsApkg error:', error);
    return { success: false, error: getErrorMessage(error) };
  }
}

/**
 * 通过 AnkiConnect 同步卡片到本机 Anki
 *
 * 直接调用后端 add_cards_to_anki_connect 命令
 */
export async function importCardsViaAnkiConnect(
  params: AnkiActionParams & { deckName?: string; noteType?: string }
): Promise<{
  success: boolean;
  importedCount: number;
  warning?: AnkiSyncWarning;
  /** 后端非致命告警（如同名 note_type 冲突），需向用户可见（F18） */
  warnings?: string[];
}> {
  const { cards, context } = params;
  const deckName =
    typeof params.deckName === 'string' && params.deckName.trim()
      ? params.deckName.trim()
      : context?.options?.deck_name || 'Default';
  const noteType =
    typeof params.noteType === 'string' && params.noteType.trim()
      ? params.noteType
      : context?.options?.note_type || 'Basic';

  if (cards.length === 0) {
    return { success: true, importedCount: 0 };
  }

  try {
    const validCards = cards
      .filter((c) => {
        const row = c as { is_error_card?: unknown; isErrorCard?: unknown };
        return row.is_error_card !== true && row.isErrorCard !== true;
      })
      .map(card => ({
        front: card.front ?? card.fields?.Front ?? '',
        back: card.back ?? card.fields?.Back ?? '',
        text: card.text ?? null,
        tags: card.tags ?? [],
        images: card.images ?? [],
        id: card.id ?? '',
        task_id: card.task_id ?? '',
        is_error_card: false,
        error_content: null,
        created_at: card.created_at ?? new Date().toISOString(),
        updated_at: card.updated_at ?? new Date().toISOString(),
        extra_fields: card.extra_fields ?? card.fields ?? {},
        template_id: card.template_id ?? null,
      }));

    // 后端签名：add_cards_to_anki_connect(selected_cards, deck_name, note_type)
    // Tauri v2 默认期望 camelCase JS 参数，自动映射到 snake_case Rust 参数
    const report = await invoke<AnkiSyncReport>('add_cards_to_anki_connect', {
      selectedCards: validCards,
      deckName,
      noteType,
    });

    const importedCount = report.added;
    let warning: AnkiSyncWarning | undefined;
    if (report.failed > 0 && report.added > 0) {
      warning = {
        code: 'anki_sync_partial',
        details: {
          total: validCards.length,
          added: report.added,
          failed: report.failed,
          duplicates: report.duplicates,
        },
      };
    } else if (report.added === 0 && report.failed === 0 && report.duplicates > 0) {
      // 全部已存在：幂等成功，不算失败
      warning = {
        code: 'anki_sync_all_duplicates',
        details: { total: validCards.length, duplicates: report.duplicates },
      };
    }

    const success = report.added > 0 || (report.failed === 0 && report.duplicates > 0);
    const warnings = Array.isArray(report.warnings)
      ? report.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      : [];
    return { success, importedCount, warning, ...(warnings.length > 0 ? { warnings } : {}) };
  } catch (error: unknown) {
    console.error('[anki] importCardsViaAnkiConnect error:', error);
    return { success: false, importedCount: 0 };
  }
}

/**
 * 记录 Anki 操作日志
 */
export function logChatAnkiEvent(event: string, data?: unknown, _context?: AnkiActionContext): void {
  console.log('[anki]', event, data);
  // 可以在这里添加更多的日志记录逻辑，如发送到后端分析
}

// ============================================================================
// 聊天卡片容器
// ============================================================================

export const FullWidthCardWrapper: React.FC<{
  children: React.ReactNode;
  className?: string;
}> = ({ children, className }) => (
  <div className={className}>{children}</div>
);

// ============================================================================
// 组件
// ============================================================================

interface AnkiCardStackPreviewProps {
  cards: AnkiCard[];
  status?: AnkiCardStackPreviewStatus;
  templateId?: string;
  /** 已加载的模板对象（向后兼容，单模板 fallback） */
  template?: CustomAnkiTemplate | null;
  /** 多模板映射：templateId → 模板对象（优先使用） */
  templateMap?: Map<string, CustomAnkiTemplate>;
  lastUpdatedAt?: number;
  errorMessage?: string;
  stableId?: string;
  debugContext?: {
    blockId?: string;
    documentId?: string;
  };
  disabled?: boolean;
  /** 由外层统一承载底部摘要与操作栏时，隐藏预览组件内部的重复总数行 */
  hideFooterSummary?: boolean;
  onClick?: () => void;
  onCardClick?: (card: AnkiCard, index: number) => void;
  className?: string;
}

const DEFAULT_PLAIN_PREVIEW_CARDS = 4;

/**
 * Anki 卡片流式预览组件
 *
 * 当 template 可用时，使用 ShadowDOM 流式卡单渲染模板 HTML/CSS（原位翻面）；
 * 否则回退到纯文本紧凑卡单展示。
 */
export const AnkiCardStackPreview: React.FC<AnkiCardStackPreviewProps> = ({
  cards,
  status = 'idle',
  template,
  templateMap,
  onClick,
  onCardClick,
  className,
  errorMessage,
  debugContext,
  disabled,
  hideFooterSummary = false,
}) => {
  const { t } = useTranslation('anki');
  const { t: tCommon } = useTranslation('common');
  const [showAllPlainCards, setShowAllPlainCards] = useState(false);
  const isError = status === 'error';
  const isCancelled = status === 'cancelled';
  const bannerMessage = isError
    ? errorMessage || t('chatV2.generateFailed')
    : isCancelled
      ? errorMessage || t('chatV2.generateCancelled')
      : null;
  const containerClassName = [
    className,
    disabled ? 'opacity-70 cursor-not-allowed' : null,
  ]
    .filter(Boolean)
    .join(' ');
  const activate = (event: React.KeyboardEvent | React.MouseEvent) => {
    if (disabled || !onClick) return;
    if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return;
    if ('key' in event) event.preventDefault();
    onClick();
  };

  // 是否使用模板渲染：有 templateMap（多模板）或有单模板且有 front_template
  const hasMultiTemplate = templateMap && templateMap.size > 0;
  const useTemplateRender = hasMultiTemplate || !!(template && template.front_template);

  if (status === 'parsing') {
    return (
      <div
        className={containerClassName}
        onClick={activate}
        onKeyDown={activate}
        role={!disabled && onClick ? 'button' : undefined}
        tabIndex={!disabled && onClick ? 0 : undefined}
      >
        <div className="text-muted-foreground text-sm animate-pulse">{t('chatV2.generating')}</div>
      </div>
    );
  }

  if (cards.length === 0) {
    // 区分"生成完成但没产出卡片"和"还没开始"
    const isReadyButEmpty = status === 'ready' && !isError && !isCancelled;
    return (
      <div
        className={containerClassName}
        onClick={activate}
        onKeyDown={activate}
        role={!disabled && onClick ? 'button' : undefined}
        tabIndex={!disabled && onClick ? 0 : undefined}
      >
        <div
          className={
            isError
              ? 'text-destructive text-sm'
              : isCancelled || isReadyButEmpty
                ? 'text-warning text-sm'
                : 'text-muted-foreground text-sm'
          }
        >
          {isError
            ? errorMessage || t('chatV2.generateFailed')
            : isCancelled
              ? errorMessage || t('chatV2.generateCancelled')
              : isReadyButEmpty
                ? t('chatV2.empty')
                : t('chatV2.noCards')}
        </div>
      </div>
    );
  }

  return (
    <div className={containerClassName}>
      {bannerMessage && (
        <div
          className={
            isError
              ? 'text-destructive text-sm mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1'
              : 'text-warning text-sm mb-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1'
          }
        >
          {bannerMessage}
        </div>
      )}
      {/* 流式紧凑卡片预览 — 原位翻面、无 3D 扑克轮播与自动播放 */}
      {useTemplateRender ? (
        <FullWidthCardWrapper className="chat-card3d-compact">
          <Card3DPreview
            cards={cards}
            template={template ?? undefined}
            templateMap={templateMap}
            debugContext={debugContext}
            onCardClick={onCardClick}
          />
        </FullWidthCardWrapper>
      ) : (
        /* 无模板时的纯文本回退（与模板卡一致默认展示前 4 张，可展开其余） */
        <div className="divide-y divide-border/50">
          {(showAllPlainCards ? cards : cards.slice(0, DEFAULT_PLAIN_PREVIEW_CARDS)).map((card, index) => (
            <div
              key={card.id || index}
              className={[
                'px-2 py-3 transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-[var(--interactive-hover)]',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={(e) => {
                if (disabled) return;
                e.stopPropagation();
                if (onCardClick) onCardClick(card, index);
                else onClick?.();
              }}
              onKeyDown={(e) => {
                if (disabled || (e.key !== 'Enter' && e.key !== ' ')) return;
                e.preventDefault();
                e.stopPropagation();
                if (onCardClick) onCardClick(card, index);
                else onClick?.();
              }}
              role={!disabled && (onCardClick || onClick) ? 'button' : undefined}
              tabIndex={!disabled && (onCardClick || onClick) ? 0 : undefined}
            >
              <div className="text-sm font-medium whitespace-pre-line line-clamp-2 break-words">
                {card.front ? <ClozeText text={card.front} revealed={false} /> : t('chatV2.frontContent')}
              </div>
              <div className="text-xs text-muted-foreground whitespace-pre-line line-clamp-3 break-words mt-1">
                {card.back ? <ClozeText text={card.back} revealed /> : t('chatV2.backContent')}
              </div>
            </div>
          ))}
          {cards.length > DEFAULT_PLAIN_PREVIEW_CARDS && (
            <div className="flex justify-center pt-1">
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowAllPlainCards((prev) => !prev);
                }}
                className="text-xs text-muted-foreground"
              >
                {showAllPlainCards ? <CaretUp size={14} /> : <CaretDown size={14} />}
                {showAllPlainCards
                  ? tCommon('card3DPreview.collapseCards', { count: DEFAULT_PLAIN_PREVIEW_CARDS })
                  : tCommon('card3DPreview.expandRemaining', {
                      count: cards.length - DEFAULT_PLAIN_PREVIEW_CARDS,
                    })}
              </DsButton>
            </div>
          )}
        </div>
      )}
      {!hideFooterSummary && (
        <div className="flex items-center justify-between mt-2 gap-2 min-w-0">
          <div className="text-xs text-muted-foreground truncate min-w-0">
            {cards.length > 0 && t('chatV2.totalCards', { count: cards.length })}
            {status === 'stored' && (
              <span className="text-success ml-1 sm:ml-2">{t('chatV2.saved')}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

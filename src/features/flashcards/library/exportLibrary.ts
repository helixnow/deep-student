/**
 * APKG / CSV 优先导出选中卡片，未勾选时按列表的筛选条件跨页导出。
 * 复用聊天 / 制卡任务台同一条多模板导出链路（每种模板一个 Anki 笔记类型，填空为 Cloze）。
 */
import { listAnkiLibraryCards } from '@/utils/chatApi';
import type { AnkiCard, AnkiLibraryCard, ListAnkiCardsParams } from '@/types';
import { serializeFlashcardsToCsv } from './csvFlashcards';
import { restoreLibraryTemplateFields } from '../reviewCardEditFields';

const PAGE_SIZE = 200;

interface ExportScope {
  params: ListAnkiCardsParams;
  total: number;
}

// Recheck the count shown in the menu. Never silently widen an empty search to the whole library.
async function loadExportCards(selected: AnkiLibraryCard[], scope?: ExportScope): Promise<AnkiLibraryCard[] | null> {
  if (selected.length > 0) return selected;
  const all: AnkiLibraryCard[] = [];
  let expected = scope?.total;
  for (let page = 1; ; page += 1) {
    const { items, total } = await listAnkiLibraryCards({ ...scope?.params, page, page_size: PAGE_SIZE });
    expected ??= total;
    if (!Number.isSafeInteger(total) || total !== expected || all.length + items.length > total) return null;
    all.push(...items);
    if (all.length === total) return new Set(all.map((card) => card.id)).size === total ? all : null;
    if (!items.length) return null;
  }
}

function toExportCard(card: AnkiLibraryCard): AnkiCard {
  return {
    ...card,
    is_error_card: false,
    extra_fields: card.extra_fields ?? card.fields ?? {},
    template_id: card.template_id ?? null,
  } as AnkiCard;
}

export type LibraryExportOutcome =
  | { status: 'exported'; count: number; filePath: string; missingMedia: number }
  | { status: 'download-requested'; fileName: string }
  | { status: 'cancelled' | 'empty' }
  | { status: 'failed'; reason?: 'incomplete' | 'no-content'; detail?: string };

export async function exportLibraryApkg(
  selected: AnkiLibraryCard[],
  deckName: string,
  scope?: ExportScope,
): Promise<LibraryExportOutcome> {
  const cards = await loadExportCards(selected, scope);
  if (!cards) return { status: 'failed', reason: 'incomplete' };
  if (cards.length === 0) return { status: 'empty' };
  const { exportCardsAsApkg } = await import('@/features/chat/anki');
  const exportCards = cards.map(toExportCard);
  if (exportCards.some((card) => card.template_id && (card.extra_fields?._source_origin === 'manual' || card.extra_fields?.Front || card.extra_fields?._anki_fields))) {
    // Export may be the first action after a cold start, before any preview loaded the templates.
    const { templateManager } = await import('@/data/ankiTemplates');
    if (!templateManager.getAllTemplates().length) await templateManager.loadTemplates();
    const templates = new Map(templateManager.getAllTemplates().map((tpl) => [tpl.id, tpl]));
    for (const [index, card] of exportCards.entries()) {
      if (card.template_id) exportCards[index] = restoreLibraryTemplateFields(card, templates.get(card.template_id));
    }
  }
  const result = await exportCardsAsApkg({ cards: exportCards, deckName });
  if (result.cancelled) return { status: 'cancelled' };
  if (!result.success || !result.filePath) {
    if (result.skippedErrorCards) return { status: 'failed', reason: 'no-content' };
    return result.error ? { status: 'failed', detail: result.error } : { status: 'failed' };
  }
  return {
    status: 'exported',
    count: cards.length - (result.skippedErrorCards ?? 0),
    filePath: result.filePath,
    missingMedia: result.missingMedia?.length ?? 0,
  };
}

export async function exportLibraryCsv(
  selected: AnkiLibraryCard[],
  options: { defaultDeck?: string; fileName?: string; title?: string } = {},
  scope?: ExportScope,
): Promise<LibraryExportOutcome> {
  const cards = await loadExportCards(selected, scope);
  if (!cards) return { status: 'failed', reason: 'incomplete' };
  if (cards.length === 0) return { status: 'empty' };
  const { fileManager } = await import('@/utils/fileManager');
  const content = serializeFlashcardsToCsv(cards, { defaultDeck: options.defaultDeck });
  const defaultFileName = options.fileName?.trim() || 'flashcards.csv';
  const result = await fileManager.saveTextFile({
    title: options.title,
    defaultFileName,
    content,
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (result.canceled) return { status: 'cancelled' };
  if (result.downloadRequested) return { status: 'download-requested', fileName: defaultFileName };
  return {
    status: 'exported',
    count: cards.length,
    filePath: result.path ?? defaultFileName,
    missingMedia: 0,
  };
}

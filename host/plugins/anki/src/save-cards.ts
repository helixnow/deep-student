/**
 * `save_anki_cards` 的语义（`src/cmd/anki_connect.rs:495-700,702-923`）：
 * 聊天卡片落库、`INSERT OR IGNORE` 回退映射与变更事件 payload。
 */
import type {
  SaveAnkiCardFailure,
  SaveAnkiCardsRequest,
  SaveAnkiCardsResponse,
} from '../../../../contracts/ipc/generated/L16-anki.ts';
import type { AnkiCard, DocumentTask } from '../../../../contracts/ipc/generated/_shared.ts';
import { focusClozeForIndex as focusClozeTextForOrdinal, inspectCloze } from '../../../../contracts/anki-cloze.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import * as repo from '../repository/anki-cards.ts';
import { serializeAnkiGenerationOptions } from './generation-options.ts';
import { nowRfc3339 } from './time.ts';

export type SaveCardsErrorType = 'Validation' | 'Database';

/** 与 Rust `AppError::validation/database` 对应；由插件入口转成 `CommandError`。 */
export class SaveCardsError extends Error {
  readonly errorType: SaveCardsErrorType;
  constructor(errorType: SaveCardsErrorType, message: string) {
    super(message);
    this.name = 'SaveCardsError';
    this.errorType = errorType;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonEmpty(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.trim() !== '';
}

export { focusClozeTextForOrdinal };

export function extractClozeOrdinals(text: string): number[] {
  return inspectCloze(text).storageIndices;
}

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isClozeSavePayload(
  request: SaveAnkiCardsRequest,
  fields: Record<string, string>,
  ordinals: readonly number[],
): boolean {
  if (Object.hasOwn(fields, '_occlusion')) return false;
  if ((request.options?.note_type ?? '').trim().toLowerCase() === 'cloze') return true;
  if (Object.hasOwn(fields, 'Text') && !Object.hasOwn(fields, 'Front')) return true;
  return ordinals.length > 0;
}

export const DEFAULT_CHAT_CARDS_DOCUMENT_NAME = 'Default';

/**
 * Resolves a locale-neutral `document_tasks.original_document_name` for saved cards.
 * Prefers explicit `options.deck_name`, then a card's `_deck` field, falling back to
 * `'Default'` (never hardcoded Chinese like `'Chat Cards 未分类'`).
 */
export function resolveSaveCardsDocumentName(request: SaveAnkiCardsRequest): string {
  const deckName = request.options?.deck_name;
  if (nonEmpty(deckName)) return deckName.trim();
  for (const card of request.cards) {
    const cardDeck = card.fields?._deck;
    if (nonEmpty(cardDeck)) return cardDeck.trim();
  }
  return DEFAULT_CHAT_CARDS_DOCUMENT_NAME;
}

/** `is_temporary_anki_card_id`（`cmd/anki_connect.rs:495-499`）。 */
export function isTemporaryAnkiCardId(raw: string): boolean {
  const id = raw.trim();
  return id === '' || id.startsWith('anki_synthetic_') || id.startsWith('chat-batch-');
}

/** `durable_anki_card_id`（`cmd/anki_connect.rs:495-500`）。 */
export function durableAnkiCardId(inputId: string | null | undefined): string {
  if (inputId !== null && inputId !== undefined) {
    const id = inputId.trim();
    if (!isTemporaryAnkiCardId(id)) return id;
  }
  return globalThis.crypto.randomUUID();
}

/** `save_anki_cards_outcome_is_acceptable`（`cmd/anki_connect.rs:662-669`）。 */
export function saveAnkiCardsOutcomeIsAcceptable(response: SaveAnkiCardsResponse): boolean {
  if (response.savedIds.length > 0 || response.duplicatedIds.length > 0) return true;
  return response.skippedIds.length > 0 && response.failed.length === 0;
}

/** `build_save_anki_cards_changed_payload`（`cmd/anki_connect.rs:671-690`）。 */
export function buildSaveAnkiCardsChangedPayload(
  response: SaveAnkiCardsResponse,
): { source: 'user'; action: 'cards_persisted'; entityIds: string[] } | null {
  const seen = new Set<string>();
  const entityIds: string[] = [];
  for (const id of [...response.savedIds, ...response.duplicatedIds]) {
    if (id.trim() === '' || seen.has(id)) continue;
    seen.add(id);
    entityIds.push(id);
  }
  return entityIds.length === 0 ? null : { source: 'user', action: 'cards_persisted', entityIds };
}

/** `apply_card_update_fallback`（`cmd/anki_connect.rs:622-660`）。 */
export function applyCardUpdateFallback(
  db: SqlExecutor,
  documentId: string,
  card: AnkiCard,
  inputIndex: number,
  persistedIds: (string | null)[],
  duplicatedIds: string[],
  skippedIds: string[],
  failed: SaveAnkiCardFailure[],
): void {
  let rows: number;
  try {
    rows = repo.updateAnkiCardRowsForDocument(db, documentId, card, nowRfc3339());
  } catch (error) {
    failed.push({ id: card.id, error: `更新已有卡片失败: ${errorText(error)}` });
    return;
  }
  if (rows > 0) {
    duplicatedIds.push(card.id);
    persistedIds[inputIndex] = card.id;
    return;
  }

  let diagnostic: boolean;
  try {
    diagnostic = repo.ankiCardIsDiagnosticInDocument(db, documentId, card.id);
  } catch (error) {
    throw new SaveCardsError('Database', `查询诊断卡失败: ${errorText(error)}`);
  }
  if (diagnostic) {
    skippedIds.push(card.id);
    return;
  }

  let existingId: string | null;
  try {
    existingId = repo.findExistingCardIdByContent(db, documentId, card);
  } catch (error) {
    throw new SaveCardsError('Database', `查询内容去重卡片失败: ${errorText(error)}`);
  }
  if (existingId !== null) {
    skippedIds.push(card.id);
    persistedIds[inputIndex] = existingId;
    return;
  }
  failed.push({
    id: card.id,
    error: '卡片 ID 不属于当前文档，且未找到可映射的内容去重卡片',
  });
}

/** `save_anki_cards_in_database`（`src/cmd/anki_connect.rs:692-923`）。 */
export function saveAnkiCardsInDatabase(
  db: DatabaseHandle,
  request: SaveAnkiCardsRequest,
): SaveAnkiCardsResponse {
  if (request.cards.length === 0) throw new SaveCardsError('Validation', 'No cards provided for saving');

  const originalDocumentName = resolveSaveCardsDocumentName(request);
  const documentId =
    [request.document_id, request.block_id, request.message_stable_id].find(nonEmpty) ?? globalThis.crypto.randomUUID();
  const taskId = globalThis.crypto.randomUUID();
  const now = nowRfc3339();
  let optionsJson: string;
  try {
    optionsJson = request.options === null || request.options === undefined
      ? '{}'
      : serializeAnkiGenerationOptions(request.options as unknown as Record<string, unknown>);
  } catch (error) {
    throw new SaveCardsError('Validation', `无法序列化制卡配置: ${errorText(error)}`);
  }

  const isUnattributedManualSave =
    !nonEmpty(request.document_id)
    && !nonEmpty(request.block_id)
    && !nonEmpty(request.message_stable_id)
    && !nonEmpty(request.business_session_id);

  const contentSegment = nonEmpty(request.document_id)
    ? `chat_document:${request.document_id}`
    : nonEmpty(request.block_id)
      ? `chat_block:${request.block_id}`
      : nonEmpty(request.message_stable_id)
        ? `chat_message:${request.message_stable_id}`
        : nonEmpty(request.business_session_id)
          ? `chat_session:${request.business_session_id}`
          : 'manual_card';

  const task: DocumentTask = {
    id: taskId,
    document_id: documentId,
    original_document_name: originalDocumentName,
    segment_index: 0,
    content_segment: contentSegment,
    status: 'Completed',
    created_at: now,
    updated_at: now,
    error_message: null,
    anki_generation_options_json: optionsJson,
  };

  const cards: AnkiCard[] = [];
  const cardInputMeta: { inputIndex: number; inputId: string | null }[] = [];
  const firstInputByCardId = new Map<string, number>();
  const splitNotes = new Map<string, AnkiCard[]>();
  for (const [index, payload] of request.cards.entries()) {
    const fields = { ...(payload.fields ?? {}) };
    if (isUnattributedManualSave && !Object.hasOwn(fields, '_source_origin')) {
      fields._source_origin = 'manual';
    }
    // A CSV batch carries its deck on the task. Keep it on each card for later moves and exports.
    if (fields._source_origin === 'csv_import' && !nonEmpty(fields._deck) && nonEmpty(request.options?.deck_name)) {
      fields._deck = request.options.deck_name.trim();
    }
    const inputId = payload.id ?? null;
    const cardId = durableAnkiCardId(inputId);
    const firstIndex = firstInputByCardId.get(cardId);
    if (firstIndex !== undefined) {
      throw new SaveCardsError(
        'Validation',
        `duplicate_card_id_in_request: id=${cardId}, firstInputIndex=${firstIndex}, duplicateInputIndex=${index}`,
      );
    }
    firstInputByCardId.set(cardId, index);

    // A hand-picked Basic model may use Text for an example or a verbatim
    // cloze snippet. Only infer the note type for legacy or generated input.
    const templateId = payload.template_id ?? request.template_id ?? null;
    const manualBasicTemplate = fields._source_origin === 'manual' && nonEmpty(templateId)
      && request.options?.note_type?.trim().toLowerCase() === 'basic';
    const candidateClozeText = fields.Text ?? payload.text ?? payload.front ?? fields.Front ?? '';
    const { storageIndices: ordinals, empty } = inspectCloze(candidateClozeText);
    const isCloze = !manualBasicTemplate && isClozeSavePayload(request, fields, ordinals);
    if (empty && !ordinals.length && !Object.hasOwn(fields, '_occlusion')
      && (isCloze || !nonEmpty(payload.back ?? fields.Back))) {
      throw new SaveCardsError('Validation', '填空卡正面必须包含有效的挖空标记');
    }

    if (isCloze) {
      const rawClozeText = fields.Text ?? payload.text ?? payload.front ?? fields.Front ?? `Chat card ${index + 1}`;
      const clozeBack = payload.back ?? fields.Extra ?? fields.Back ?? '';
      const explicitOrd = parseNonNegativeInt(fields.AnkiCardOrd);

      if (fields.AnkiCardScope !== 'note' && explicitOrd === null && ordinals.length >= 2) {
        const noteKey = nonEmpty(fields._note_key)
          ? fields._note_key.trim()
          : `cloze_${cardId}`;
        const start = cards.length;
        for (const [siblingIdx, ordinal] of ordinals.entries()) {
          const siblingId = siblingIdx === 0 ? cardId : globalThis.crypto.randomUUID();
          const siblingFields: Record<string, string> = {
            ...fields,
            Text: rawClozeText,
            AnkiCardOrd: String(ordinal - 1),
            _note_key: noteKey,
          };
          if (!Object.hasOwn(siblingFields, 'Extra') && clozeBack.trim() !== '') {
            siblingFields.Extra = clozeBack;
          }
          const focused = focusClozeTextForOrdinal(rawClozeText, ordinal);
          cards.push({
            front: focused,
            back: clozeBack,
            text: focused,
            tags: [...(payload.tags ?? [])],
            images: [...(payload.images ?? [])],
            id: siblingId,
            task_id: taskId,
            is_error_card: false,
            error_content: null,
            created_at: now,
            updated_at: now,
            extra_fields: siblingFields,
            template_id: templateId,
          });
          cardInputMeta.push({ inputIndex: index, inputId: siblingIdx === 0 ? inputId : null });
        }
        if (!nonEmpty(fields._note_key) && inputId && !isTemporaryAnkiCardId(inputId)) {
          splitNotes.set(cardId, cards.slice(start));
        }
        continue;
      }

      const clozeFields: Record<string, string> = {
        ...fields,
        Text: rawClozeText,
      };
      if (!Object.hasOwn(clozeFields, 'Extra') && clozeBack.trim() !== '') {
        clozeFields.Extra = clozeBack;
      }
      const focused = fields.AnkiCardScope !== 'note' && explicitOrd !== null && ordinals.length >= 2
        ? focusClozeTextForOrdinal(rawClozeText, explicitOrd + 1)
        : rawClozeText;
      cards.push({
        front: focused,
        back: clozeBack,
        text: focused,
        tags: [...(payload.tags ?? [])],
        images: [...(payload.images ?? [])],
        id: cardId,
        task_id: taskId,
        is_error_card: false,
        error_content: null,
        created_at: now,
        updated_at: now,
        extra_fields: clozeFields,
        template_id: templateId,
      });
      cardInputMeta.push({ inputIndex: index, inputId });
      continue;
    }

    const front = payload.front ?? fields.Front ?? `Chat card ${index + 1}`;
    const back = payload.back ?? fields.Back ?? '';
    if (!Object.hasOwn(fields, 'Front')) fields.Front = front;
    if (!Object.hasOwn(fields, 'Back')) fields.Back = back;

    const text = payload.text ?? null;
    const card: AnkiCard = {
      front,
      back,
      text,
      tags: [...(payload.tags ?? [])],
      images: [...(payload.images ?? [])],
      id: cardId,
      task_id: taskId,
      is_error_card: false,
      error_content: null,
      created_at: now,
      updated_at: now,
      extra_fields: fields,
      template_id: templateId,
    };
    if (card.text === null && !manualBasicTemplate) card.text = card.extra_fields.Text ?? null;
    cards.push(card);
    cardInputMeta.push({ inputIndex: index, inputId });
  }

  try {
    return db.transaction((tx) => {
      const duplicatedIds: string[] = [];
      const skippedIds: string[] = [];
      const failed: SaveAnkiCardFailure[] = [];
      const persistedIds: (string | null)[] = cards.map(() => null);
      for (const { id, noteKey } of repo.storedClozeNoteKeys(tx, documentId, [...splitNotes.keys()])) {
        if (typeof noteKey !== 'string' || !noteKey.trim()) continue;
        for (const sibling of splitNotes.get(id) ?? []) sibling.extra_fields._note_key = noteKey;
      }
      let savedIds: string[];
      try {
        savedIds = repo.saveDocumentTaskWithCardsAtomic(tx, task, cards);
      } catch (error) {
        if (!errorText(error).startsWith('no_cards_saved_in_atomic_insert:')) throw error;
        savedIds = [];
      }
      const inserted = new Set(savedIds);
      for (const [index, card] of cards.entries()) {
        if (inserted.has(card.id)) persistedIds[index] = card.id;
        else applyCardUpdateFallback(tx, documentId, card, index, persistedIds, duplicatedIds, skippedIds, failed);
      }

      const cardIdMappings = persistedIds.flatMap((persistedId, cardIdx) => {
        if (persistedId === null) return [];
        const { inputIndex, inputId } = cardInputMeta[cardIdx]!;
        return [{ inputIndex, inputId, persistedId }];
      });
      const firstMapped = cardIdMappings[0]?.persistedId;
      const existing = !savedIds.length && firstMapped ? repo.getCardsByIds(tx, [firstMapped])[0] : undefined;
      const response: SaveAnkiCardsResponse = {
        savedIds, taskId: existing?.task_id ?? taskId, cardIdMappings, skippedIds, duplicatedIds, failed,
      };
      if (!saveAnkiCardsOutcomeIsAcceptable(response)) {
        if (failed.length > 0) {
          const detail = failed.map((failure) => `${failure.id}: ${failure.error}`).join('; ');
          throw new SaveCardsError('Validation', `未能保存任何卡片：${detail}`);
        }
        throw new SaveCardsError('Validation', '未能保存任何卡片，请检查输入数据');
      }
      if (firstMapped && nonEmpty(request.business_session_id)) {
        try {
          repo.setDocumentSessionSource(tx, documentId, request.business_session_id);
        } catch (error) {
          throw new SaveCardsError('Database', `保存文档来源会话失败: ${errorText(error)}`);
        }
      }
      return response;
    }, { behavior: 'immediate' });
  } catch (error) {
    if (error instanceof SaveCardsError) throw error;
    throw new SaveCardsError('Database', `保存卡片事务失败: ${errorText(error)}`);
  }
}

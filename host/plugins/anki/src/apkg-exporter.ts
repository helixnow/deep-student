/**
 * APKG 导出（`dstu-anki/src/apkg_exporter_service.rs` 全量移植）。
 *
 * 产物是 Anki 可导入的 `.apkg`：`collection.anki2`（Anki 2 schema）+ `media`
 * 清单 + 数字命名的媒体条目。单模板与多模板路径共用字段解析、Cloze ord、
 * 调度回写与媒体收集逻辑。
 */
import { encodeUtf8 } from '../../../platform/util/utf8.ts';
import { compareUtf8, utf8ByteLength } from '../../../platform/util/portable.ts';
import { hostPath as path } from '../../../platform/util/path.ts';
import type { AnkiCard } from '../../../../contracts/ipc/generated/_shared.ts';
import type { CustomAnkiTemplate } from '../../../../contracts/ipc/generated/L16-anki.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type { AnkiLogger } from './logger.ts';
import { ioErrorText, resolveSyncedAnkiMedia } from './files.ts';
import { ankiLocalRuntime } from './local-runtime.ts';
import {
  createAnkiSchema,
  insertCardRow,
  insertCollectionRow,
  insertNoteRow,
  insertRevlogRowIfAbsent,
} from '../repository/apkg-export.ts';
import { buildZip, type ZipEntry } from './apkg-zip.ts';
import {
  defaultOcclusionConfig,
  formatAnkiIoCloze,
  parseOcclusionField,
  validateSpec,
  type OcclusionSpec,
} from './image-occlusion.ts';

import {
  APKG_EXPORT_DECK_ID,
  APKG_MODEL_ID_BASE,
  DEEP_STUDENT_COLLAPSE_CLOZE_ORDS_KEY,
  DEEP_STUDENT_TEMPLATE_ID_KEY,
  MAX_EXPORT_MEDIA_FILE_BYTES,
  RESERVED_IMPORT_METADATA_FIELDS,
  type TemplateConfigTuple,
} from './apkg-export-constants.ts';
import type { ApkgExportCard, CardSchedRestore, RevlogExport } from './apkg-export-model.ts';
import {
  ANKI_COLLECTION_CONFIG,
  buildExportDeckPlan,
  cleanTemplatePlaceholders,
  clozeCardOrds,
  containsClozeMarker,
  convertOcclusionCardForExport,
  createBasicModel,
  createClozeModel,
  createTemplateModel,
  fileNameOf,
  fieldChecksum,
  formatIoRects,
  fsrsSchedRestore,
  humanizeCitationMarkers,
  initializeAnkiDatabaseWithTemplate,
  insertCollection,
  isInternalProtocolField,
  isReservedImportMetadataField,
  nextApkgCardId,
  nextApkgNoteId,
  normalizeCardsForExport,
  occlusionMediaFileName,
  resolveCardDeckName,
  resolveCardFieldValue,
  sanitizeApkgFieldValue,
  cardSchedRestore,
  stableModelIdForTemplate,
  stableNoteGuid,
  uniqueNoteGuid,
} from './apkg-export-model.ts';
export * from './apkg-export-constants.ts';
export * from './apkg-export-model.ts';


export interface ApkgExportRuntime {
  logger: Pick<AnkiLogger, 'warn'>;
  mediaRoot?: string;
  openDatabase(filePath: string): DatabaseHandle;
  closeDatabase(handle: DatabaseHandle): void;
  /** `std::env::temp_dir()`。 */
  tempDir: string;
  now?: () => number;
}

export interface ApkgExportReport {
  exportedMedia: number;
  missingMedia: string[];
  warnings: string[];
}

/** `(note_id, guid, flds, sort_field, csum, tags, card_ords, schedules, instance, deck_ids?)`。 */
export type AnkiNoteRecord = [
  noteId: string,
  guid: string,
  fields: string,
  sortField: string,
  csum: number,
  tags: string,
  cardOrds: number[],
  schedules: Array<CardSchedRestore | null>,
  instance: boolean,
  deckIds?: number[],
];

// ============================== 记录转换 ==============================

export function isImportedClozeInstance(card: AnkiCard): boolean {
  const scope = card.extra_fields.AnkiCardScope;
  if (scope === 'note') return false;
  if (!card.extra_fields.AnkiModelId) return false;
  if (scope === 'card') return true;
  return card.template_id === null && card.extra_fields.AnkiCardOrd !== undefined;
}

function parseNonNegativeOrd(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function importedSourceKey(card: AnkiCard): [string, string, string] | null {
  const modelId = card.extra_fields.AnkiModelId;
  if (modelId === undefined) throw new Error('导入卡片缺少 AnkiModelId');
  const noteId = card.extra_fields.AnkiNoteId;
  if (noteId === undefined) throw new Error('导入卡片缺少 AnkiNoteId');
  return [card.task_id, modelId, noteId];
}

/** `convert_cards_to_anki_records_with_fields`（`apkg_exporter_service.rs:1532-1703`）。 */
export function convertCardsToAnkiRecordsWithFields(
  cards: readonly AnkiCard[],
  modelName: string,
  templateFields: readonly string[] | null,
  logger?: Pick<AnkiLogger, 'warn'>,
  cardDeckIds?: readonly number[],
  cardNoteKeys?: readonly (string | null)[],
  source?: { guids: ReadonlyMap<AnkiCard, string>; used: Set<string>; reversible?: boolean },
): AnkiNoteRecord[] {
  const records: AnkiNoteRecord[] = [];
  const isClozeModel = modelName.toLowerCase() === 'cloze';
  const usedGuids = source?.used ?? new Set<string>();
  const importedNotes = new Map<string, number>();
  const localClozeNotes = new Map<string, number>();

  for (let cardIndex = 0; cardIndex < cards.length; cardIndex += 1) {
    const card = cards[cardIndex]!;
    const cardDeckId = cardDeckIds?.[cardIndex];
    const noteId = nextApkgNoteId();
    const reversed = source?.reversible && card.extra_fields.AnkiCardOrd === '1';
    const instance = !!source?.reversible || (isClozeModel && isImportedClozeInstance(card));
    const sourceKey = instance ? importedSourceKey(card) : null;
    const rawLocalNoteKey = !instance && isClozeModel
      ? (cardNoteKeys?.[cardIndex]?.trim() || card.extra_fields._note_key?.trim() || null)
      : null;
    const localOrd = rawLocalNoteKey !== null ? parseNonNegativeOrd(card.extra_fields.AnkiCardOrd) : null;
    const isLocalClozeSibling = rawLocalNoteKey !== null && localOrd !== null;

    // Edited imported cards, like local split siblings, store the focused
    // ordinal in front/text and retain the full note in extra_fields.Text.
    let effectiveCard = reversed ? { ...card, front: card.back, back: card.front } : card;
    if (isLocalClozeSibling || (instance && isClozeModel)) {
      const fullClozeText = card.extra_fields.Text?.trim() || card.extra_fields.text?.trim() || '';
      if (fullClozeText !== '' && containsClozeMarker(fullClozeText)) {
        effectiveCard = {
          ...card,
          front: fullClozeText,
          text: fullClozeText,
        };
      }
      // Earlier editors wrote Extra even when the original model only used
      // Back Extra. Keep genuinely separate fields intact on custom models.
      if (instance && templateFields?.includes('Back Extra') && !templateFields.includes('Extra')
          && card.extra_fields.Extra !== undefined && card.extra_fields.Extra === card.back) {
        effectiveCard = {
          ...effectiveCard,
          extra_fields: { ...effectiveCard.extra_fields, 'Back Extra': card.back },
        };
      }
    }

    let fields: string;
    let sortField: string;
    if (templateFields !== null) {
      const values = templateFields.map((fieldName) =>
        sanitizeApkgFieldValue(resolveCardFieldValue(effectiveCard, fieldName, logger)));
      fields = values.join('\u001f');
      sortField = values[0] ?? '';
    } else {
      const front = sanitizeApkgFieldValue(cleanTemplatePlaceholders(effectiveCard.front));
      const back = sanitizeApkgFieldValue(cleanTemplatePlaceholders(effectiveCard.back));
      fields = `${front}\u001f${back}`;
      sortField = front;
    }

    const cleanedTags = effectiveCard.tags
      .map((tag) => cleanTemplatePlaceholders(tag))
      .filter((tag) => tag !== '')
      .sort((a, b) => compareUtf8(a, b));
    const uniqueTags = [...new Set(cleanedTags)];
    const tags = uniqueTags.join(' ');
    const csum = fieldChecksum(sortField);

    let cardOrds: number[];
    let matchesLocalClozeOrd = false;
    if (isClozeModel) {
      const allOrds = clozeCardOrds(resolveCardFieldValue(effectiveCard, 'Text', logger));
      if (instance) {
        const ord = Number(card.extra_fields.AnkiCardOrd);
        if (!Number.isInteger(ord) || !allOrds.includes(ord)) {
          throw new Error(`卡片 ${card.id} 的挖空编号与正文不一致`);
        }
        cardOrds = [ord];
      } else if (isLocalClozeSibling && allOrds.includes(localOrd)) {
        matchesLocalClozeOrd = true;
        cardOrds = [localOrd];
      } else {
        cardOrds = allOrds;
      }
    } else {
      cardOrds = [reversed ? 1 : 0];
    }

    const schedule = cardSchedRestore(card);

    if (sourceKey !== null) {
      const key = `${sourceKey[0]}\u0000${sourceKey[1]}\u0000${sourceKey[2]}`;
      const existingIndex = importedNotes.get(key);
      if (existingIndex !== undefined) {
        const record = records[existingIndex]!;
        if (record[2] !== fields || record[5] !== tags) {
          throw new Error('同一笔记的字段或标签不同。请统一后导出，或只选一张。');
        }
        const ord = cardOrds[0]!;
        const position = record[6].indexOf(ord);
        if (position >= 0) {
          const existingSchedule = record[7][position] ?? null;
          if (JSON.stringify(existingSchedule) !== JSON.stringify(schedule)) {
            throw new Error(`同源挖空卡片 ${card.id} 的复习进度不一致`);
          }
        } else {
          record[6].push(ord);
          record[7].push(schedule);
          if (record[9] !== undefined && cardDeckId !== undefined) {
            record[9].push(cardDeckId);
          }
        }
        continue;
      }
    } else if (matchesLocalClozeOrd && rawLocalNoteKey !== null) {
      const localKey = `${card.task_id}\u0000${rawLocalNoteKey}`;
      const existingIndex = localClozeNotes.get(localKey);
      if (existingIndex !== undefined) {
        const record = records[existingIndex]!;
        if (record[2] === fields && record[5] === tags) {
          const ord = cardOrds[0]!;
          if (!record[6].includes(ord)) {
            record[6].push(ord);
            record[7].push(schedule);
            if (record[9] !== undefined && cardDeckId !== undefined) {
              record[9].push(cardDeckId);
            }
          }
          continue;
        }
      }
    }

    let guid: string;
    const originalGuid = source?.guids.get(card);
    if (sourceKey !== null) {
      importedNotes.set(`${sourceKey[0]}\u0000${sourceKey[1]}\u0000${sourceKey[2]}`, records.length);
    }
    if (originalGuid && !usedGuids.has(originalGuid)) {
      guid = originalGuid;
      usedGuids.add(guid);
    } else if (sourceKey !== null) {
      const identityCard: AnkiCard = structuredClone(card);
      identityCard.id = `apkg:${utf8ByteLength(sourceKey[0])}:${sourceKey[0]}`
        + `:${utf8ByteLength(sourceKey[1])}:${sourceKey[1]}`
        + `:${utf8ByteLength(sourceKey[2])}:${sourceKey[2]}`;
      guid = uniqueNoteGuid(identityCard, usedGuids);
    } else if (matchesLocalClozeOrd && rawLocalNoteKey !== null) {
      const localKey = `${card.task_id}\u0000${rawLocalNoteKey}`;
      const identityCard: AnkiCard = structuredClone(effectiveCard);
      identityCard.id = `local-cloze:${utf8ByteLength(card.task_id)}:${card.task_id}`
        + `:${utf8ByteLength(rawLocalNoteKey)}:${rawLocalNoteKey}`;
      if (!localClozeNotes.has(localKey)) {
        localClozeNotes.set(localKey, records.length);
      }
      guid = uniqueNoteGuid(identityCard, usedGuids);
    } else {
      guid = uniqueNoteGuid(effectiveCard, usedGuids);
    }

    const recordInstance = instance || matchesLocalClozeOrd;
    if (cardDeckIds !== undefined && cardDeckId !== undefined) {
      records.push([
        String(noteId),
        guid,
        fields,
        sortField,
        csum,
        tags,
        cardOrds,
        cardOrds.map(() => schedule),
        recordInstance,
        cardOrds.map(() => cardDeckId),
      ]);
    } else {
      records.push([
        String(noteId),
        guid,
        fields,
        sortField,
        csum,
        tags,
        cardOrds,
        cardOrds.map(() => schedule),
        recordInstance,
      ]);
    }
  }
  return records;
}

// ============================== 写入 collection ==============================

function insertRevlogRow(db: DatabaseHandle, cardId: number, entry: RevlogExport): void {
  let id = entry.idMs;
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const inserted = insertRevlogRowIfAbsent(db, {
      id,
      cardId,
      ease: entry.ease,
      ivl: entry.ivl,
      lastIvl: entry.lastIvl,
      factor: entry.factor,
      timeMs: entry.timeMs,
      kind: entry.kind,
    });
    if (inserted) return;
    id += 1;
  }
  throw new Error('复习记录主键冲突过多');
}

export function insertAnkiCardRows(
  db: DatabaseHandle,
  noteId: number,
  deckId: number,
  nowSeconds: number,
  cardOrds: readonly number[],
  nextDue: { value: number },
  schedule: CardSchedRestore | null,
): void {
  for (const ord of cardOrds) {
    const cardId = nextApkgCardId();
    if (schedule !== null && schedule.fsrs !== null) {
      const fsrs = schedule.fsrs;
      insertCardRow(db, {
        id: cardId,
        noteId,
        deckId,
        ord,
        mod: nowSeconds,
        type: fsrs.cardType,
        queue: fsrs.queue,
        due: fsrs.cardType === 0 ? nextDue.value++ : schedule.due,
        ivl: schedule.ivl,
        factor: schedule.factor,
        reps: schedule.reps,
        lapses: schedule.lapses,
        left: fsrs.left,
        data: fsrs.data,
      });
      for (const entry of fsrs.revlog) insertRevlogRow(db, cardId, entry);
      continue;
    }
    if (schedule !== null) {
      insertCardRow(db, {
        id: cardId,
        noteId,
        deckId,
        ord,
        mod: nowSeconds,
        type: 2,
        queue: 2,
        due: schedule.due,
        ivl: schedule.ivl,
        factor: schedule.factor,
        reps: schedule.reps,
        lapses: schedule.lapses,
        left: 0,
        data: '',
      });
      continue;
    }
    const due = nextDue.value;
    nextDue.value += 1;
    insertCardRow(db, {
      id: cardId,
      noteId,
      deckId,
      ord,
      mod: nowSeconds,
      type: 0,
      queue: 0,
      due,
      ivl: 0,
      factor: 2500,
      reps: 0,
      lapses: 0,
      left: 0,
      data: '',
    });
  }
}

export function insertAnkiNoteRecords(
  db: DatabaseHandle,
  records: readonly AnkiNoteRecord[],
  modelId: number,
  deckId: number,
  nowSeconds: number,
  nextDue: { value: number },
): void {
  for (const [noteId, guid, fields, sortField, csum, tags, ords, schedules, instance, deckIds] of records) {
    const parsedNoteId = Number(noteId);
    if (!Number.isSafeInteger(parsedNoteId)) throw new Error(`invalid note id: ${noteId}`);
    insertNoteRow(db, {
      id: parsedNoteId,
      guid,
      modelId,
      mod: nowSeconds,
      tags,
      fields,
      sortField: cleanTemplatePlaceholders(sortField),
      csum,
      data: JSON.stringify({ deepStudentCardScope: instance ? 'card' : 'note' }),
    });
    for (let index = 0; index < ords.length; index += 1) {
      const targetDeckId = deckIds?.[index] ?? deckId;
      insertAnkiCardRows(db, parsedNoteId, targetDeckId, nowSeconds, [ords[index]!], nextDue, schedules[index] ?? null);
    }
  }
}

// ============================== 媒体 ==============================

export interface CollectedMedia {
  entries: Array<{ name: string; data: Uint8Array }>;
  missing: string[];
  warnings: string[];
}

/** `collect_media_entries`（`apkg_exporter_service.rs:1723-1780`）。 */
export function collectMediaEntries(cards: readonly AnkiCard[], logger?: Pick<AnkiLogger, 'warn'>, mediaRoot?: string): CollectedMedia {
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  const missing: string[] = [];
  const warnings: string[] = [];
  const seenSources = new Map<string, string>();

  for (const card of cards) {
    for (const reference of card.images) {
      let imagePath = reference;
      try {
        if (mediaRoot) imagePath = resolveSyncedAnkiMedia(mediaRoot, reference);
      } catch {
        logger?.warn(`已导入的媒体不可用: ${reference}`);
        missing.push(reference);
        continue;
      }
      const fileName = fileNameOf(imagePath);
      if (fileName === null) {
        logger?.warn(`媒体路径无有效文件名，跳过: ${imagePath}`);
        missing.push(imagePath);
        continue;
      }
      const firstSource = seenSources.get(fileName);
      if (firstSource !== undefined) {
        if (firstSource !== imagePath) {
          const message = `媒体同名冲突：${firstSource} 与 ${imagePath} 文件名相同（${fileName}），仅导出首个来源，后者被跳过`;
          logger?.warn(message);
          warnings.push(message);
        }
        continue;
      }
      seenSources.set(fileName, imagePath);
      try {
        const stat = ankiLocalRuntime().stat(imagePath);
        if (stat.size > MAX_EXPORT_MEDIA_FILE_BYTES) {
          const message = `媒体文件超过 ${MAX_EXPORT_MEDIA_FILE_BYTES} 字节导出上限，已跳过: ${imagePath} (${stat.size} 字节)`;
          logger?.warn(message);
          warnings.push(message);
          missing.push(imagePath);
          continue;
        }
        entries.push({ name: fileName, data: ankiLocalRuntime().readBytes(imagePath) });
      } catch (error) {
        logger?.warn(`读取媒体文件失败，跳过并继续导出 ${imagePath}: ${ioErrorText(error)}`);
        missing.push(imagePath);
      }
    }
  }
  return { entries, missing, warnings };
}

function mediaZipEntries(media: CollectedMedia): ZipEntry[] {
  const map: Record<string, string> = {};
  media.entries.forEach((entry, index) => {
    map[String(index)] = entry.name;
  });
  const entries: ZipEntry[] = [{ name: 'media', data: encodeUtf8(JSON.stringify(map)) }];
  media.entries.forEach((entry, index) => {
    entries.push({ name: String(index), data: entry.data });
  });
  return entries;
}

function writeZipFile(outputPath: string, entries: readonly ZipEntry[]): number {
  const parent = path.dirname(outputPath);
  ankiLocalRuntime().mkdirp(parent);
  const tempPath = path.join(parent, `.${path.basename(outputPath)}.${globalThis.crypto.randomUUID()}.tmp`);
  const archive = buildZip(entries);
  ankiLocalRuntime().writeBytes(tempPath, archive);
  ankiLocalRuntime().rename(tempPath, outputPath);
  return ankiLocalRuntime().stat(outputPath).size;
}

function createTempDir(runtime: ApkgExportRuntime): string {
  const now = runtime.now?.() ?? Date.now();
  const dir = path.join(runtime.tempDir, `anki_export_${Math.floor(now / 1000)}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`);
  ankiLocalRuntime().mkdirp(dir);
  return dir;
}

/** Rust 单模板清理失败 warn，multi-report 的 `let _ = remove_dir_all` 只忽略同一错误。 */
function cleanupTempDir(tempDir: string): string | null {
  try {
    ankiLocalRuntime().collections?.remove(path.join(tempDir, 'collection.anki2'));
    ankiLocalRuntime().removeDir(tempDir);
    return null;
  } catch (error) {
    return ioErrorText(error);
  }
}

function cloneCards(cards: readonly ApkgExportCard[]): ApkgExportCard[] {
  return cards.map((card) => structuredClone(card));
}

function appendExtraFieldKeys(
  fields: string[],
  cards: readonly AnkiCard[],
): void {
  const extraKeys = cards
    .flatMap((card) => Object.keys(card.extra_fields))
    .filter((key) => !isInternalProtocolField(key));
  extraKeys.sort((a, b) => compareUtf8(a.toLowerCase(), b.toLowerCase()));
  const deduped: string[] = [];
  for (const key of extraKeys) {
    if (!deduped.some((existing) => existing.toLowerCase() === key.toLowerCase())) deduped.push(key);
  }
  for (const key of deduped) {
    if (!fields.some((field) => field.toLowerCase() === key.toLowerCase())) fields.push(key);
  }
}

function ensureMandatoryFields(fields: string[], mandatory: readonly string[]): void {
  for (const name of mandatory) {
    if (!fields.some((field) => field.toLowerCase() === name.toLowerCase())) fields.push(name);
  }
}

function isClozeNoteType(noteType: string): boolean {
  return noteType.toLowerCase() === 'cloze';
}

function writeExport(
  runtime: ApkgExportRuntime,
  cards: ApkgExportCard[],
  deckName: string,
  noteType: string,
  outputPath: string,
  templateConfig: TemplateConfigTuple | null,
  fullTemplate: CustomAnkiTemplate | null,
): ApkgExportReport {
  if (cards.length === 0) throw new Error('没有卡片可以导出');
  const normalized = cloneCards(cards);
  const resolvedDeckNames = normalized.map((card) => resolveCardDeckName(card, deckName));
  const deckPlan = buildExportDeckPlan(resolvedDeckNames, deckName);
  const cardDeckIds = resolvedDeckNames.map(
    (resolved) => deckPlan.deckIdByName.get(resolved) ?? deckPlan.primaryDeckId,
  );
  const cardNoteKeys = normalized.map((card) => card.extra_fields._note_key?.trim() || null);
  normalizeCardsForExport(normalized);
  const cardsForMedia = cloneCards(normalized);
  const tempDir = createTempDir(runtime);
  const dbPath = path.join(tempDir, 'collection.anki2');
  const nowMs = runtime.now?.() ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);

  try {
    const db = runtime.openDatabase(dbPath);
    try {
      createAnkiSchema(db);
      const cloze = isClozeNoteType(noteType);
      const fields = templateConfig !== null
        ? [...templateConfig[1]]
        : cloze
          ? ['Text', 'Extra']
          : ['Front', 'Back'];
      appendExtraFieldKeys(fields, normalized);
      ensureMandatoryFields(fields, cloze ? ['Text', 'Extra'] : ['Front', 'Back']);

      const modelConfig: TemplateConfigTuple = templateConfig !== null
        ? [templateConfig[0], fields, templateConfig[2], templateConfig[3], templateConfig[4]]
        : cloze
          ? [
            'Cloze',
            fields,
            '{{cloze:Text}}',
            '{{cloze:Text}}<br>{{Extra}}',
            '.card {\n font-family: arial;\n font-size: 20px;\n text-align: center;\n color: black;\n background-color: white;\n}\n.cloze {\n font-weight: bold;\n color: blue;\n}',
          ]
          : [
            noteType,
            fields,
            '{{Front}}',
            '{{FrontSide}}\n\n<hr id=answer>\n\n{{Back}}',
            '.card {\n font-family: arial;\n font-size: 20px;\n text-align: center;\n color: black;\n background-color: white;\n}',
          ];

      const fullTemplateId = fullTemplate !== null && 'id' in fullTemplate ? fullTemplate.id : null;
      const [deckId, modelId] = initializeAnkiDatabaseWithTemplate(
        db,
        deckName,
        noteType,
        modelConfig,
        fullTemplateId,
        nowSeconds,
        deckPlan.decks,
      );

      const records = convertCardsToAnkiRecordsWithFields(
        normalized,
        noteType,
        fields,
        runtime.logger,
        cardDeckIds,
        cardNoteKeys,
      );
      db.exec('BEGIN IMMEDIATE');
      try {
        insertAnkiNoteRecords(db, records, modelId, deckId, nowSeconds, { value: 1 });
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      runtime.closeDatabase(db);
    }

    const media = collectMediaEntries(cardsForMedia, runtime.logger, runtime.mediaRoot);
    const entries: ZipEntry[] = [
      { name: 'collection.anki2', data: ankiLocalRuntime().collections?.read(dbPath) ?? ankiLocalRuntime().readBytes(dbPath) },
      ...mediaZipEntries(media),
    ];
    const size = writeZipFile(outputPath, entries);
    if (size === 0) throw new Error(`APKG文件为空 (0字节)，路径: ${outputPath}`);
    return { exportedMedia: media.entries.length, missingMedia: media.missing, warnings: media.warnings };
  } finally {
    const cleanupError = cleanupTempDir(tempDir);
    if (cleanupError !== null) runtime.logger.warn(`警告：清理临时目录失败: ${cleanupError}`);
  }
}

/** Rust `export_cards_to_apkg_with_full_template`：丢弃报告的入口额外记录缺失媒体汇总。 */
export function exportCardsToApkgWithFullTemplate(
  runtime: ApkgExportRuntime,
  cards: readonly ApkgExportCard[],
  deckName: string,
  noteType: string,
  outputPath: string,
  templateConfig: TemplateConfigTuple | null,
  fullTemplate: CustomAnkiTemplate | null,
): void {
  const report = exportCardsToApkgWithFullTemplateReport(
    runtime, cards, deckName, noteType, outputPath, templateConfig, fullTemplate,
  );
  if (report.missingMedia.length > 0) {
    const paths = report.missingMedia.map((name) => JSON.stringify(name)).join(', ');
    runtime.logger.warn(`APKG 导出完成，但 ${report.missingMedia.length} 个媒体文件缺失: [${paths}]`);
  }
}

/** `export_cards_to_apkg_with_full_template_report`（`apkg_exporter_service.rs:1866-2072`）。 */
export function exportCardsToApkgWithFullTemplateReport(
  runtime: ApkgExportRuntime,
  cards: readonly ApkgExportCard[],
  deckName: string,
  noteType: string,
  outputPath: string,
  templateConfig: TemplateConfigTuple | null,
  fullTemplate: CustomAnkiTemplate | null,
): ApkgExportReport {
  return writeExport(runtime, cloneCards(cards), deckName, noteType, outputPath, templateConfig, fullTemplate);
}

interface ImportedGroup {
  id: number;
  name: string;
  fields: string[];
  cloze: boolean;
  reversible: boolean;
  cards: AnkiCard[];
}

/** 只恢复可确认的字段布局，不执行外部卡片模板中的脚本。 */
function importedLayout(card: AnkiCard): Omit<ImportedGroup, 'cards'> | null {
  const extra = card.extra_fields;
  const id = Number(extra.AnkiModelId);
  if (card.template_id || !extra._anki_guid || !extra._anki_fields || !extra.AnkiModelName ||
      !Number.isSafeInteger(id) || id <= 0 || id === APKG_MODEL_ID_BASE || id === APKG_MODEL_ID_BASE - 1) return null;
  let fields: unknown;
  try { fields = JSON.parse(extra._anki_fields); }
  catch { return null; }
  if (!Array.isArray(fields) || fields.length < 2 || fields.length > 512 ||
      !fields.every((name): name is string => typeof name === 'string' && name.trim() !== '' &&
        !isInternalProtocolField(name) && !/[{}:\r\n]/.test(name)) ||
      new Set(fields).size !== fields.length) return null;
  const cloze = card.text !== null;
  if (cloze ? !fields.includes('Text') : !fields.includes('Front') || !fields.includes('Back')) return null;
  return { id, name: extra.AnkiModelName, fields, cloze, reversible: extra._anki_reversed === '1' };
}

function importedModel(group: ImportedGroup, deckId: number, now: number) {
  const { id, name, fields, cloze, reversible } = group;
  const model = cloze ? createClozeModel(now) : createBasicModel(now);
  const extras = fields.filter(field => cloze ? field !== 'Text' : field !== 'Front' && field !== 'Back');
  const answer = cloze ? '{{cloze:Text}}' : '{{FrontSide}}<hr id=answer>{{Back}}';
  const result = createTemplateModel(String(id), name, fields, cloze ? '{{cloze:Text}}' : '{{Front}}',
    answer + extras.map(field => `{{#${field}}}<br>{{${field}}}{{/${field}}}`).join(''),
    model.css, cloze ? 1 : 0, now);
  result.did = deckId;
  // 回传时让原集合保留自己的模板样式和排版，仅更新笔记内容。
  result.mod = 0;
  result.tmpls[0]!.name = model.tmpls[0]!.name;
  result.req = [[0, cloze ? 'all' : 'any', [fields.indexOf(cloze ? 'Text' : 'Front')]]];
  if (reversible) {
    result.tmpls.push({
      ...result.tmpls[0]!, name: 'Card 2', ord: 1, qfmt: '{{Back}}', afmt: '{{FrontSide}}<hr id=answer>{{Front}}',
    });
    result.req.push([1, 'any', [fields.indexOf('Back')]]);
  }
  return result;
}

/** `export_multi_template_apkg_report`（`apkg_exporter_service.rs:2101-2385`）。 */
export function exportMultiTemplateApkgReport(
  runtime: ApkgExportRuntime,
  cards: readonly ApkgExportCard[],
  deckName: string,
  outputPath: string,
  templateMap: ReadonlyMap<string, CustomAnkiTemplate>,
): ApkgExportReport {
  if (cards.length === 0) throw new Error('没有卡片可以导出');
  const normalized = cloneCards(cards);
  const resolvedDeckNames = normalized.map((card) => resolveCardDeckName(card, deckName));
  const deckPlan = buildExportDeckPlan(resolvedDeckNames, deckName);
  const cardDeckIdByCard = new Map<AnkiCard, number>();
  const noteKeyByCard = new Map<AnkiCard, string>();
  normalized.forEach((card, index) => {
    cardDeckIdByCard.set(
      card,
      deckPlan.deckIdByName.get(resolvedDeckNames[index]!) ?? deckPlan.primaryDeckId,
    );
    const noteKey = card.extra_fields._note_key?.trim();
    if (noteKey) noteKeyByCard.set(card, noteKey);
  });
  const imported = new Map<number, ImportedGroup>();
  const importedCards = new Set<AnkiCard>();
  const guids = new Map<AnkiCard, string>();
  const used = new Set<string>();
  const templateIds = new Set(normalized.flatMap(card => card.template_id ? [stableModelIdForTemplate(card.template_id)] : []));
  const forwards = new Map<string, AnkiCard>();
  for (const card of normalized) {
    const { _anki_guid: guid, AnkiCardOrd: ord } = card.extra_fields;
    if (guid && ord === '0') forwards.set(guid, card);
  }
  for (const card of normalized) {
    const guid = card.extra_fields._anki_guid;
    // 单独选择反向卡、或两个方向已经分别改写：按眼前问答独立导出，避免覆写原笔记。
    if (card.extra_fields._anki_reversed === '1') {
      const forward = guid && forwards.get(guid);
      if (!forward || forward.task_id !== card.task_id || forward.front !== card.back || forward.back !== card.front ||
          forward.extra_fields.AnkiModelId !== card.extra_fields.AnkiModelId ||
          forward.extra_fields.AnkiNoteId !== card.extra_fields.AnkiNoteId ||
          JSON.stringify([...forward.tags].sort()) !== JSON.stringify([...card.tags].sort())) continue;
    }
    if (!guid || !/^[!-~]{1,128}$/.test(guid)) continue;
    guids.set(card, guid);
    const layout = importedLayout(card);
    if (!layout || templateIds.has(layout.id)) continue;
    const group = imported.get(layout.id) ?? { ...layout, cards: [] as AnkiCard[] };
    if (group.cloze !== layout.cloze || group.fields.join('\u001f') !== layout.fields.join('\u001f')) continue;
    group.reversible ||= layout.reversible;
    group.cards.push(card);
    imported.set(layout.id, group);
    importedCards.add(card);
  }
  normalizeCardsForExport(normalized);
  const cardsForMedia = cloneCards(normalized);
  const tempDir = createTempDir(runtime);
  const dbPath = path.join(tempDir, 'collection.anki2');
  const nowMs = runtime.now?.() ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);

  try {
    const db = runtime.openDatabase(dbPath);
    try {
      createAnkiSchema(db);
      const deckId = deckPlan.primaryDeckId;

      const groups = new Map<string, AnkiCard[]>();
      const noTemplateCards: AnkiCard[] = [];
      const noTemplateClozeCards: AnkiCard[] = [];
      for (const card of normalized) {
        if (importedCards.has(card)) continue;
        const templateId = card.template_id?.trim();
        if (templateId !== undefined && templateId !== '') {
          const group = groups.get(templateId);
          if (group === undefined) groups.set(templateId, [card]);
          else group.push(card);
        } else if (containsClozeMarker(resolveCardFieldValue(card, 'Text', runtime.logger))) {
          noTemplateClozeCards.push(card);
        } else {
          noTemplateCards.push(card);
        }
      }

      const models: Record<string, unknown> = {};
      for (const group of imported.values()) {
        models[String(group.id)] = importedModel(group, deckId, nowSeconds);
      }
      const modelIds = new Map<string, number>();
      const modelFields = new Map<string, string[]>();
      for (const [templateId, groupCards] of groups) {
        const modelId = stableModelIdForTemplate(templateId);
        modelIds.set(templateId, modelId);
        const template = templateMap.get(templateId);
        if (template !== undefined) {
          const fields = [...template.fields];
          appendExtraFieldKeys(fields, groupCards);
          const cloze = isClozeNoteType(template.note_type);
          ensureMandatoryFields(fields, cloze ? ['Text', 'Extra', 'Front', 'Back'] : ['Front', 'Back']);
          const model = createTemplateModel(
            String(modelId),
            template.name,
            fields,
            template.front_template,
            template.back_template,
            template.css_style,
            cloze ? 1 : 0,
            nowSeconds,
          );
          model.did = deckId;
          modelFields.set(templateId, fields);
          const modelValue = model as unknown as Record<string, unknown>;
          modelValue[DEEP_STUDENT_TEMPLATE_ID_KEY] = templateId;
          modelValue[DEEP_STUDENT_COLLAPSE_CLOZE_ORDS_KEY] = true;
          models[String(modelId)] = modelValue;
        } else {
          modelFields.set(templateId, ['Front', 'Back']);
          const model = createBasicModel(nowSeconds) as unknown as Record<string, unknown>;
          model.id = modelId;
          model.did = deckId;
          models[String(modelId)] = model;
        }
      }

      const fallbackModelId = APKG_MODEL_ID_BASE;
      const fallbackClozeModelId = APKG_MODEL_ID_BASE - 1;
      const fallbackClozeFields = ['Text', 'Extra', 'Front', 'Back'];
      const fallbackBasicFields = ['Front', 'Back'];
      appendExtraFieldKeys(fallbackBasicFields, noTemplateCards);
      appendExtraFieldKeys(fallbackClozeFields, noTemplateClozeCards);
      if (noTemplateClozeCards.length > 0) {
        const model = createTemplateModel(
          String(fallbackClozeModelId),
          'Cloze',
          fallbackClozeFields,
          '{{cloze:Text}}',
          '{{cloze:Text}}<br>{{Extra}}',
          createClozeModel(nowSeconds).css,
          1,
          nowSeconds,
        );
        model.did = deckId;
        models[String(fallbackClozeModelId)] = model;
      }
      if (noTemplateCards.length > 0) {
        const base = createBasicModel(nowSeconds);
        const basic = createTemplateModel(String(fallbackModelId), base.name, fallbackBasicFields,
          base.tmpls[0]!.qfmt, base.tmpls[0]!.afmt, base.css, 0, nowSeconds);
        basic.did = deckId;
        models[String(fallbackModelId)] = basic;
      }

      insertCollection(db, models, deckPlan.decks, nowSeconds);

      const deckIdsFor = (batch: readonly AnkiCard[]): number[] =>
        batch.map((card) => cardDeckIdByCard.get(card) ?? deckId);
      const noteKeysFor = (batch: readonly AnkiCard[]): Array<string | null> =>
        batch.map((card) => noteKeyByCard.get(card) ?? null);

      db.exec('BEGIN IMMEDIATE');
      try {
        const nextDue = { value: 1 };
        for (const group of imported.values()) {
          const records = convertCardsToAnkiRecordsWithFields(
            group.cards, group.cloze ? 'Cloze' : 'Basic', group.fields, runtime.logger,
            deckIdsFor(group.cards), noteKeysFor(group.cards), { guids, used, reversible: group.reversible },
          );
          insertAnkiNoteRecords(db, records, group.id, deckId, nowSeconds, nextDue);
        }
        for (const [templateId, groupCards] of groups) {
          const modelId = modelIds.get(templateId) ?? fallbackModelId;
          const fields = modelFields.get(templateId) ?? ['Front', 'Back'];
          const template = templateMap.get(templateId);
          const cloze = template !== undefined && isClozeNoteType(template.note_type);
          const records = convertCardsToAnkiRecordsWithFields(
            groupCards,
            cloze ? 'Cloze' : 'Basic',
            fields,
            runtime.logger,
            deckIdsFor(groupCards),
            noteKeysFor(groupCards), { guids, used },
          );
          insertAnkiNoteRecords(db, records, modelId, deckId, nowSeconds, nextDue);
        }
        const basicRecords = convertCardsToAnkiRecordsWithFields(
          noTemplateCards,
          'Basic',
          fallbackBasicFields,
          runtime.logger,
          deckIdsFor(noTemplateCards), undefined, { guids, used },
        );
        insertAnkiNoteRecords(db, basicRecords, fallbackModelId, deckId, nowSeconds, nextDue);
        const clozeRecords = convertCardsToAnkiRecordsWithFields(
          noTemplateClozeCards,
          'Cloze',
          fallbackClozeFields,
          runtime.logger,
          deckIdsFor(noTemplateClozeCards),
          noteKeysFor(noTemplateClozeCards), { guids, used },
        );
        insertAnkiNoteRecords(db, clozeRecords, fallbackClozeModelId, deckId, nowSeconds, nextDue);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      runtime.closeDatabase(db);
    }

    const media = collectMediaEntries(cardsForMedia, runtime.logger, runtime.mediaRoot);
    const entries: ZipEntry[] = [
      { name: 'collection.anki2', data: ankiLocalRuntime().collections?.read(dbPath) ?? ankiLocalRuntime().readBytes(dbPath) },
      ...mediaZipEntries(media),
    ];
    writeZipFile(outputPath, entries);
    return { exportedMedia: media.entries.length, missingMedia: media.missing, warnings: media.warnings };
  } finally {
    // Rust multi-report 不记录清理日志，且不得以清理错误替换主结果。
    cleanupTempDir(tempDir);
  }
}

/** `ApkgExportReport` 的 serde 投影（空数组字段省略）。 */
export function apkgExportReportJson(report: ApkgExportReport): {
  exportedMedia: number;
  missingMedia?: string[];
  warnings?: string[];
} {
  return {
    exportedMedia: report.exportedMedia,
    ...(report.missingMedia.length === 0 ? {} : { missingMedia: report.missingMedia }),
    ...(report.warnings.length === 0 ? {} : { warnings: report.warnings }),
  };
}

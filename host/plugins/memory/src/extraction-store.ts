/**
 * Model-driven extraction — TS mirror of `compaction_flush.rs` and `auto_extractor.rs`.
 * The service keeps the public facade; this store owns the prompt → parse → store pipelines.
 */
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import type {
  ExtractionResult, FlushApplyOptions, FlushApplyResult, FlushExtraction, FlushFactOutcome,
  FlushReport, MemoryDecisionCompletion, MemoryExtractionProvenance, MemoryOperationScope,
  MemoryPurpose, MemoryType, SmartWriteOutput,
} from '../api.ts';
import type { AuditEntryInput } from '../repository/audit.ts';
import {
  cacheResult, clearReservation, flushFactReceiptKey, getCachedResult, renewReservation, tryReserve,
} from '../repository/idempotency.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import {
  buildFlushPrompt, flushExtractionIsEmpty, flushSegmentTooShort, parseFlushResponse,
  truncateFlushSegment,
} from './compaction-flush.ts';
import {
  buildExtractionPrompt, filterTransientCandidates, parseExtractionResponseFull, shouldSkipExtraction,
  truncateExtractionInput,
} from './auto-extractor.ts';
import type { DailyLogAppendOutcome } from './daily-log-store.ts';
import { localDate } from './daily-log.ts';
import { errorText } from './memory-utils.ts';

export interface ExtractionStoreHost {
  readonly db: DatabaseHandle;
  readonly activeScope?: MemoryOperationScope | null;
  scoped(scope: MemoryOperationScope | null | undefined): ExtractionStoreHost;
  provenanceTags(): string[];
  activeWriteRootId(): string | null;
  memoryDecisionCompletion(): MemoryDecisionCompletion;
  writeSmart(folderPath: string | null | undefined, title: string, content: string,
    memoryType: MemoryType, purpose: MemoryPurpose | null, idempotencyKey: string | null | undefined,
    source?: 'handler' | 'tool_call' | 'auto_extract', sessionId?: string | null): Promise<SmartWriteOutput>;
  appendDailyLog(date: string, entry: string, beforeFirstCommit?: () => void,
    provenanceTags?: readonly string[]): DailyLogAppendOutcome;
  getProfileSummary(): string | null;
  refreshProfileSummary(): void;
  audit(entry: Partial<AuditEntryInput> & Pick<AuditEntryInput, 'operation' | 'success'>): void;
  warn(message: string): void;
  info(message: string): void;
  debug(message: string): void;
}

function provenanceToOperationScope(
  provenance: MemoryExtractionProvenance | null | undefined,
): MemoryOperationScope | undefined {
  if (!provenance) return undefined;
  if (provenance.unavailable) {
    return {
      sessionId: provenance.sessionId ?? null,
      messageId: provenance.messageId ?? null,
      spaceId: provenance.spaceId ?? null,
      namespaceFolderId: provenance.namespaceFolderId ?? null,
      memoryScope: provenance.memoryScope ?? 'global_only',
      unavailable: true,
      unavailableReason: provenance.unavailableReason ?? 'unavailable',
    };
  }
  const hasExplicitContext = provenance.spaceId !== undefined
    || provenance.memoryScope !== undefined
    || provenance.namespaceFolderId !== undefined;
  if (!hasExplicitContext) {
    if (provenance.sessionId || provenance.messageId) {
      return {
        sessionId: provenance.sessionId ?? null,
        messageId: provenance.messageId ?? null,
        spaceId: null,
        memoryScope: 'global_only',
      };
    }
    return undefined;
  }
  const spaceId = provenance.spaceId ?? null;
  return {
    sessionId: provenance.sessionId ?? null,
    messageId: provenance.messageId ?? null,
    spaceId,
    namespaceFolderId: provenance.namespaceFolderId ?? null,
    workspaceId: provenance.workspaceId ?? null,
    rootFolderId: provenance.rootFolderId ?? null,
    contextLabel: provenance.contextLabel ?? null,
    memoryScope: spaceId === null ? 'global_only' : (provenance.memoryScope ?? 'space_and_global'),
  };
}

function turnExtractionReceiptKey(provenance: MemoryExtractionProvenance | null | undefined): string | null {
  const sid = provenance?.sessionId?.trim() ?? '';
  const mid = provenance?.messageId?.trim() ?? '';
  if (sid === '' || mid === '') return null;
  const vid = provenance?.variantId?.trim() || 'single';
  return `auto_extract_turn:${sid}:${mid}:${vid}`;
}

export class MemoryExtractionStore {
  private readonly host: ExtractionStoreHost;
  constructor(host: ExtractionStoreHost) { this.host = host; }

  /** Rust `CompactionMemoryFlush::extract` (`compaction_flush.rs:95`). */
  async extractCompactionSegment(segmentText: string,
    signal?: AbortSignal | null): Promise<FlushExtraction> {
    const trimmed = rustTrim(segmentText);
    if (flushSegmentTooShort(trimmed)) return { facts: [], activities: [] };
    const prompt = buildFlushPrompt(truncateFlushSegment(trimmed));
    try {
      const output = await this.host.memoryDecisionCompletion()
        .callMemoryDecisionRawPrompt(prompt, signal ?? undefined);
      return parseFlushResponse(output.assistant_message);
    } catch (error) {
      throw new Error(`Memory flush LLM call failed: ${errorText(error)}`);
    }
  }

  /**
   * Rust `process_claimed_memory_flush` persistence half (`memory_flush.rs:780-870`):
   * each fact commits the note and its `compaction_flush:<segment>:fact:<i>`
   * receipt in one transaction; activities use the daily-log CAS/dedupe loop.
   */
  async applyFlushExtraction(extraction: FlushExtraction,
    options: FlushApplyOptions): Promise<FlushApplyResult> {
    const factsCompleted = options.factsCompleted ?? 0;
    const activitiesCompleted = options.activitiesCompleted ?? 0;
    if (!Number.isInteger(factsCompleted) || factsCompleted < 0
      || factsCompleted > extraction.facts.length
      || !Number.isInteger(activitiesCompleted) || activitiesCompleted < 0
      || activitiesCompleted > extraction.activities.length) {
      throw new Error('memory flush ledger progress exceeds extraction length');
    }

    const report: FlushReport = {
      facts_extracted: extraction.facts.length, facts_stored: 0,
      activities_extracted: extraction.activities.length, activities_stored: 0,
    };
    const facts: FlushFactOutcome[] = [];
    const activities: Array<{ index: number; noteId: string; appended: boolean; reason: string }> = [];
    let factsDone = factsCompleted;
    let activitiesDone = activitiesCompleted;

    for (let index = factsCompleted; index < extraction.facts.length; index += 1) {
      const fact = extraction.facts[index]!;
      const key = options.segmentId === null || options.segmentId === ''
        ? null : flushFactReceiptKey(options.segmentId, index);
      const output = await this.host.writeSmart(fact.folder, fact.title, fact.content,
        'fact', null, key, 'auto_extract', options.sessionId);
      const stored = output.event === 'ADD' || output.event === 'UPDATE'
        || output.event === 'APPEND';
      if (stored) report.facts_stored += 1;
      facts.push({ index, idempotencyKey: key, output, stored });
      factsDone = index + 1;
      options.onProgress?.(factsDone, activitiesDone);
    }

    for (let index = activitiesCompleted; index < extraction.activities.length; index += 1) {
      const activity = extraction.activities[index]!;
      const outcome = this.host.appendDailyLog(localDate(), activity, undefined, this.host.provenanceTags());
      if (outcome.appended) report.activities_stored += 1;
      activities.push({ index, noteId: outcome.noteId, appended: outcome.appended,
        reason: outcome.reason });
      activitiesDone = index + 1;
      options.onProgress?.(factsDone, activitiesDone);
    }

    return {
      report, factsCompleted: factsDone, activitiesCompleted: activitiesDone,
      facts, activities,
    };
  }

  /**
   * Rust `CompactionMemoryFlush::store_extraction` (`compaction_flush.rs:115-167`):
   * the best-effort path used by ordinary compaction. A failed fact or activity is
   * logged and skipped; the remaining items still run. Ledger-driven workers use
   * `applyFlushExtraction` instead so their progress/retry semantics stay separate.
   */
  private async storeFlushExtraction(extraction: FlushExtraction, sessionId: string | null): Promise<FlushReport> {
    const report: FlushReport = {
      facts_extracted: extraction.facts.length, facts_stored: 0,
      activities_extracted: extraction.activities.length, activities_stored: 0,
    };
    for (const fact of extraction.facts) {
      try {
        const output = await this.host.writeSmart(fact.folder, fact.title, fact.content,
          'fact', null, null, 'auto_extract', sessionId);
        if (output.event === 'ADD' || output.event === 'UPDATE' || output.event === 'APPEND') {
          report.facts_stored += 1;
        } else {
          this.host.debug(`[MemoryFlush] Fact skipped (event=${output.event}): '${fact.title}'`);
        }
      } catch (error) {
        this.host.warn(`[MemoryFlush] Failed to store fact '${fact.title}': ${errorText(error)}`);
      }
    }
    for (const activity of extraction.activities) {
      try {
        if (this.host.appendDailyLog(localDate(), activity).appended) report.activities_stored += 1;
      } catch (error) {
        this.host.warn(`[DailyLog] Failed to append entry: ${errorText(error)}`);
      }
    }
    if (report.facts_stored > 0 || report.activities_stored > 0) {
      this.host.info(`[MemoryFlush] Flushed before compaction: facts ${report.facts_stored}`
        + `/${report.facts_extracted}, activities ${report.activities_stored}`
        + `/${report.activities_extracted}`);
    }
    return report;
  }

  /** Rust `CompactionMemoryFlush::flush_segment` (`compaction_flush.rs:78`). */
  async flushSegment(segmentText: string, sessionId: string | null,
    signal?: AbortSignal | null): Promise<FlushReport> {
    const extraction = await this.extractCompactionSegment(segmentText, signal);
    if (flushExtractionIsEmpty(extraction)) {
      return {
        facts_extracted: 0, facts_stored: 0,
        activities_extracted: 0, activities_stored: 0,
      };
    }
    return this.storeFlushExtraction(extraction, sessionId);
  }

  /** Rust `MemoryAutoExtractor::extract_candidates_and_activities` (`auto_extractor.rs:62`). */
  async extractMemoryCandidates(userContent: string, assistantContent: string,
    existingProfile: string | null, signal?: AbortSignal | null): Promise<ExtractionResult> {
    if (shouldSkipExtraction(userContent, assistantContent)) {
      return { candidates: [], activities: [] };
    }
    const prompt = buildExtractionPrompt(
      truncateExtractionInput(userContent), truncateExtractionInput(assistantContent),
      existingProfile);
    let output: { assistant_message: string };
    try {
      output = await this.host.memoryDecisionCompletion()
        .callMemoryDecisionRawPrompt(prompt, signal ?? undefined);
    } catch (error) {
      throw new Error(`LLM extraction call failed: ${errorText(error)}`);
    }
    const parsed = parseExtractionResponseFull(output.assistant_message);
    const result: ExtractionResult = {
      candidates: filterTransientCandidates(parsed.candidates, userContent),
      activities: parsed.activities,
    };
    this.host.debug(`[MemoryAutoExtractor] Extracted ${result.candidates.length} candidate memories, `
      + `${result.activities.length} activities from conversation`);
    return result;
  }

  /** Rust `MemoryAutoExtractor::extract_and_store` (`auto_extractor.rs:100`). */
  async extractAndStoreMemory(
    userContent: string,
    assistantContent: string,
    signal?: AbortSignal | null,
    provenance?: MemoryExtractionProvenance | null,
  ): Promise<number> {
    if (provenance?.unavailable) {
      this.host.debug(
        `[MemoryAutoExtractor] Originating scope unavailable (${provenance.unavailableReason ?? 'unknown'}), skipping extraction`,
      );
      return 0;
    }

    const opScope = provenanceToOperationScope(provenance);
    const targetHost = opScope !== undefined ? this.host.scoped(opScope) : this.host;

    const turnReceiptKey = turnExtractionReceiptKey(provenance);
    let turnReservation: ReturnType<typeof tryReserve> | undefined;
    if (turnReceiptKey !== null) {
      try {
        const alreadyDone = getCachedResult(targetHost.db, turnReceiptKey);
        if (alreadyDone !== undefined) {
          targetHost.debug(`[MemoryAutoExtractor] Turn already extracted (${turnReceiptKey}), skipping replay`);
          return 0;
        }
        turnReservation = tryReserve(targetHost.db, turnReceiptKey);
        if (turnReservation === undefined) {
          targetHost.debug(`[MemoryAutoExtractor] Turn extraction already in progress (${turnReceiptKey}), skipping duplicate`);
          return 0;
        }
      } catch {
        turnReservation = undefined;
      }
    }

    // Rust `OpTimer` wraps `Instant` (audit_log.rs:270-284): monotonic, truncated to ms.
    const startedAt = performance.now();
    try {
      let existingProfile: string | null;
      try {
        existingProfile = targetHost.getProfileSummary();
      } catch {
        existingProfile = null;
      }
      const { candidates, activities } = await this.extractMemoryCandidates(
        userContent, assistantContent, existingProfile, signal);

      if (turnReservation !== undefined) {
        try { renewReservation(targetHost.db, turnReservation); }
        catch (err) { targetHost.debug(`[MemoryAutoExtractor] renewReservation skipped: ${errorText(err)}`); }
      }

      const provTags = targetHost.provenanceTags();
      const sessionId = provenance?.sessionId ?? targetHost.activeScope?.sessionId ?? null;

      if (activities.length > 0) {
        let appended = 0;
        for (const activity of activities) {
          try {
            if (targetHost.appendDailyLog(localDate(), activity, undefined, provTags).appended) appended += 1;
          } catch (error) {
            targetHost.warn(`[DailyLog] Failed to append entry: ${errorText(error)}`);
          }
        }
        if (appended > 0) {
          targetHost.info(`[MemoryAutoExtractor] Appended ${appended}/${activities.length} `
            + 'activities to daily log');
        }
      }

      if (candidates.length === 0) {
        if (turnReservation !== undefined) {
          try {
            cacheResult(targetHost.db, turnReservation, {
              noteId: '',
              event: 'NONE',
              isNew: false,
              confidence: 1,
              reason: 'no_candidates',
              resourceId: null,
              downgraded: false,
            });
          } catch (err) {
            targetHost.debug(`[MemoryAutoExtractor] cacheResult(no_candidates) skipped: ${errorText(err)}`);
          }
        }
        targetHost.debug('[MemoryAutoExtractor] No candidate memories extracted, skipping');
        return 0;
      }

      const seen = new Set<string>();
      let stored = 0;
      for (const [candidateIndex, candidate] of candidates.entries()) {
        const dedupeKey = [
          (candidate.folder ?? '').trim().toLowerCase(),
          candidate.title.trim().toLowerCase(),
          candidate.content.trim().toLowerCase(),
        ].join('|');
        if (!seen.has(dedupeKey)) seen.add(dedupeKey);
        else {
          targetHost.debug(`[MemoryAutoExtractor] Skip duplicated candidate in same batch: '${candidate.title}'`);
          continue;
        }
        const factIdempotencyKey = turnReceiptKey !== null
          ? `${turnReceiptKey}:fact:${candidateIndex}`
          : null;
        try {
          const output = await targetHost.writeSmart(
            candidate.folder,
            candidate.title,
            candidate.content,
            'fact',
            null,
            factIdempotencyKey,
            'auto_extract',
            sessionId,
          );
          if (output.event === 'ADD' || output.event === 'UPDATE' || output.event === 'APPEND'
            || output.event === 'DELETE') {
            stored += 1;
            targetHost.info(`[MemoryAutoExtractor] Auto-stored memory: event=${output.event}, `
              + `note_id=${output.noteId}, title='${candidate.title}'`);
          } else {
            targetHost.debug(`[MemoryAutoExtractor] Skipped (event=${output.event}): `
              + `'${candidate.title}' — ${output.reason}`);
          }
        } catch (error) {
          targetHost.warn(`[MemoryAutoExtractor] Failed to store '${candidate.title}': ${errorText(error)}`);
        }
      }

      if (turnReservation !== undefined) {
        try {
          cacheResult(targetHost.db, turnReservation, {
            noteId: '',
            event: stored > 0 ? 'ADD' : 'NONE',
            isNew: stored > 0,
            confidence: 1,
            reason: `stored:${stored}`,
            resourceId: null,
            downgraded: false,
          });
        } catch (err) {
          targetHost.debug(`[MemoryAutoExtractor] cacheResult(stored) skipped: ${errorText(err)}`);
        }
      }

      const resolvedWriteFolderId = targetHost.activeWriteRootId();
      targetHost.audit({
        source: 'auto_extract',
        operation: 'extract',
        success: true,
        sessionId,
        reason: `提取 ${candidates.length} 条候选，写入 ${stored} 条`,
        durationMs: Math.trunc(performance.now() - startedAt),
        extraJson: JSON.stringify({
          candidates: candidates.length,
          stored,
          ...(provenance?.messageId ? { messageId: provenance.messageId } : {}),
          ...(provenance?.spaceId ? { spaceId: provenance.spaceId } : {}),
          ...(resolvedWriteFolderId ? { namespaceFolderId: resolvedWriteFolderId } : {}),
        }),
      });
      if (stored > 0) {
        try { targetHost.refreshProfileSummary(); }
        catch (error) {
          targetHost.warn(`[MemoryAutoExtractor] Profile refresh after batch store failed: ${errorText(error)}`);
        }
      }
      targetHost.info(`[MemoryAutoExtractor] Pipeline complete: ${stored}/${candidates.length} `
        + 'candidates stored');
      return stored;
    } catch (error) {
      if (turnReservation !== undefined) {
        try { clearReservation(targetHost.db, turnReservation); }
        catch (err) { targetHost.debug(`[MemoryAutoExtractor] clearReservation skipped: ${errorText(err)}`); }
      }
      throw error;
    }
  }
}

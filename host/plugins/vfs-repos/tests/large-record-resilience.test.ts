import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import diagnostics from '../../../platform/diagnostics/index.ts';
import paths from '../../../platform/paths/index.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import notes from '../../notes/index.ts';
import vfsRepos from '../index.ts';
import { retainsAsset } from '../repository/attachment-utils.ts';

const GIANT_TARGET_BYTES = 8_912_896; // 8.5 MiB
const TS_BASE = '2026-12-25T10:00:00.000Z';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildLargeMarkdown(targetBytes: number, tag: string): string {
  const head = `# Large Study Compendium (${tag})\n\n[HEAD:${tag}]\n\n`;
  const mid = `\n[MID:${tag}]\n\n`;
  const tail = `\n[TAIL:${tag}]\n`;
  const block = '## Section\nWave propagation and harmonic analysis with equation $E = mc^2$.\n\n';
  const budget = targetBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(mid, 'utf8') - Buffer.byteLength(tail, 'utf8');
  const half = Math.floor(budget / 2);
  const blockBytes = Buffer.byteLength(block, 'utf8');
  const repeats = Math.floor(half / blockBytes);
  const firstHalf = block.repeat(repeats);
  const secondHalf = block.repeat(repeats);
  const remainder = budget - Buffer.byteLength(firstHalf, 'utf8') - Buffer.byteLength(secondHalf, 'utf8');
  const full = head + firstHalf + mid + secondHalf + 'A'.repeat(remainder) + tail;
  expect(Buffer.byteLength(full, 'utf8')).toBe(targetBytes);
  return full;
}

function buildLargePaperJson(minBytes: number, targetHash: string): string {
  const unit = 'Question stem content for large paper payload verification. '.repeat(24);
  const sections: Array<{ index: number; stem: string }> = [];
  let approx = 256;
  let index = 0;
  while (approx < minBytes + 128 * 1024) {
    const stem = `[S${index}] ${unit}`;
    sections.push({ index, stem });
    approx += Buffer.byteLength(stem, 'utf8') + 28;
    index += 1;
  }
  const serialized = JSON.stringify({
    version: 2,
    title: 'Large Paper',
    images: [{ id: 'img_large_01', hash: targetHash }],
    answers: [],
    sections,
  });
  expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThanOrEqual(minBytes);
  return serialized;
}

function buildLargeChatHistoryJson(minBytes: number): { serialized: string; messageCount: number } {
  const unit = 'Chat turn body content for diagnostics verification. '.repeat(24);
  const messages: Array<{ role: string; content: string; timestamp: string }> = [];
  let approx = 2;
  let index = 0;
  while (approx < minBytes) {
    const item = {
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `[M${index}] ${unit}`,
      timestamp: TS_BASE,
    };
    messages.push(item);
    approx += Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    index += 1;
  }
  const serialized = JSON.stringify(messages);
  expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThanOrEqual(minBytes);
  return { serialized, messageCount: messages.length };
}

function seedNoteRow(
  vfs: DatabaseHandle,
  params: { id: string; resourceId: string; title: string; body: string; updatedAt?: string },
): void {
  const updatedAt = params.updatedAt ?? TS_BASE;
  vfs.run(
    `INSERT INTO resources (id, hash, type, source_id, source_table, storage_mode, data, ref_count, created_at, updated_at, index_state, device_id, local_version)
     VALUES (?1, ?2, 'note', ?3, 'notes', 'inline', ?4, 1, ?5, ?5, 'pending', 'dev-test', 1)`,
    [params.resourceId, sha256Hex(params.body), params.id, params.body, updatedAt],
  );
  vfs.run(
    `INSERT INTO notes (id, resource_id, title, tags, is_favorite, created_at, updated_at, device_id, local_version)
     VALUES (?1, ?2, ?3, '["study"]', 0, ?4, ?4, 'dev-test', 1)`,
    [params.id, params.resourceId, params.title, updatedAt],
  );
}

describe('large record resilience, malformed JSON isolation, and crash-recovery quarantine', { timeout: 120_000 }, () => {
  let root: string;
  let storage: ReturnType<typeof createStorageService>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let vfs: DatabaseHandle;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'large-record-resilience-'));
    storage = createStorageService({ baseDir: root, dataLocalDir: root });
    await storage.migrations.runAll();
    host = await createTestHost();
    host.ctx.provide('storage', storage);
    host.ctx.provide('settings', createSettingsStore({
      db: () => storage.database('mistakes'),
      secureStore: () => null,
      isSensitiveKey: () => false,
    }));
    await host.install(paths, diagnostics, vfsRepos, notes);
    vfs = storage.database('vfs');
  }, 120_000);

  afterEach(async () => {
    await host?.dispose();
    storage?.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 120_000);

  it('quarantines a repeatedly crashing indexing resource and advances to healthy and 8.5 MiB records', () => {
    const giantBody = buildLargeMarkdown(GIANT_TARGET_BYTES, 'INDEX_GIANT');
    const giantSha = sha256Hex(giantBody);
    seedNoteRow(vfs, { id: 'n-normal-1', resourceId: 'res-normal-1', title: 'Normal 1', body: '# Normal 1', updatedAt: '2026-12-25T10:00:01Z' });
    seedNoteRow(vfs, { id: 'n-giant', resourceId: 'res-giant', title: 'Giant 8.5 MiB', body: giantBody, updatedAt: '2026-12-25T10:00:02Z' });
    seedNoteRow(vfs, { id: 'n-normal-2', resourceId: 'res-normal-2', title: 'Normal 2', body: '# Normal 2', updatedAt: '2026-12-25T10:00:03Z' });
    seedNoteRow(vfs, { id: 'n-poison', resourceId: 'res-poison', title: 'Poison', body: '# Crash trigger', updatedAt: '2026-12-25T10:00:09Z' });
    vfs.run(
      `INSERT INTO vfs_index_units
         (id, resource_id, unit_index, text_content, text_required, text_state, mm_required, mm_state, created_at, updated_at)
       VALUES ('unit-poison', 'res-poison', 0, '# Crash trigger', 1, 'pending', 0, 'disabled', 1, 1)`,
    );

    const { indexStates, maintenance } = host.ctx.vfsRepo;

    for (let cycle = 1; cycle <= 3; cycle += 1) {
      const claimed = indexStates.claimPendingResources(vfs, 1, 3);
      expect(claimed).toEqual(['res-poison']);
      vfs.run("UPDATE vfs_index_units SET text_state = 'indexing' WHERE id = 'unit-poison'");
      const recovered = maintenance.recoverStuckIndexingWithConn(vfs, Date.now());
      expect(recovered).toBeGreaterThanOrEqual(1);

      const row = vfs.get<{ index_state: string; index_retry_count: number; index_error: string | null }>(
        'SELECT index_state, index_retry_count, index_error FROM resources WHERE id = ?1',
        ['res-poison'],
      );
      expect(row?.index_retry_count).toBe(cycle);
      if (cycle < 3) {
        expect(row?.index_state).toBe('pending');
      } else {
        expect(row?.index_state).toBe('failed');
        expect(row?.index_error).toContain('quarantined');
      }
    }

    expect(vfs.get<{ text_state: string; text_error: string | null }>(
      "SELECT text_state, text_error FROM vfs_index_units WHERE id = 'unit-poison'",
    )).toEqual({
      text_state: 'failed',
      text_error: 'quarantined: interrupted by repeated crashes',
    });

    const nextClaims: string[] = [];
    for (let step = 0; step < 10; step += 1) {
      const batch = indexStates.claimPendingResources(vfs, 1, 3);
      if (batch.length === 0) break;
      const resourceId = batch[0]!;
      nextClaims.push(resourceId);
      const unitId = `unit-${resourceId}`;
      vfs.run(
        `INSERT OR REPLACE INTO vfs_index_units
           (id, resource_id, unit_index, text_content, text_required, text_state, mm_required, mm_state, created_at, updated_at)
         VALUES (?1, ?2, 0, 'indexed', 1, 'indexed', 0, 'disabled', 1, 1)`,
        [unitId, resourceId],
      );
      vfs.run(
        `INSERT OR REPLACE INTO vfs_index_segments
           (id, unit_id, segment_index, modality, embedding_dim, lance_row_id, content_text, content_hash, start_pos, end_pos, created_at, updated_at)
         VALUES (?1, ?2, 0, 'text', 4, ?3, 'indexed', 'indexed-hash', 0, 7, 1, 1)`,
        [`seg-${resourceId}`, unitId, `row-${resourceId}`],
      );
      indexStates.markIndexed(vfs, resourceId, 'indexed-hash');
    }
    expect(nextClaims).toEqual(['res-normal-2', 'res-giant', 'res-normal-1']);

    const storedGiant = vfs.pluck<string>('SELECT data FROM resources WHERE id = ?1', ['res-giant']);
    expect(Buffer.byteLength(storedGiant ?? '', 'utf8')).toBe(GIANT_TARGET_BYTES);
    expect(sha256Hex(storedGiant ?? '')).toBe(giantSha);
  });

  it('retainsAsset isolates malformed document_json rows while matching 8.5 MiB and nested answer assets', () => {
    const largeHash = 'a'.repeat(64);
    const answerHash = 'c'.repeat(64);
    const largePaper = buildLargePaperJson(GIANT_TARGET_BYTES, largeHash);

    vfs.run(
      `INSERT INTO qbank_papers (id, exam_id, title, document_json, created_at, updated_at)
       VALUES ('paper-corrupt', 'exam-1', 'Corrupt Paper', '{"answers":[broken', ?1, ?1)`,
      [TS_BASE],
    );
    vfs.run(
      `INSERT INTO qbank_papers (id, exam_id, title, document_json, created_at, updated_at)
       VALUES ('paper-large', 'exam-2', 'Large Paper', ?1, ?2, ?2)`,
      [largePaper, TS_BASE],
    );
    vfs.run(
      `INSERT INTO qbank_papers (id, exam_id, title, document_json, created_at, updated_at)
       VALUES ('paper-nested-answer', 'exam-3', 'Answer Paper', ?1, ?2, ?2)`,
      [JSON.stringify({ title: 'Nested', answers: [JSON.stringify({ asset: { hash: answerHash } })] }), TS_BASE],
    );

    expect(retainsAsset(vfs, 'f'.repeat(64))).toBe(false);
    expect(retainsAsset(vfs, largeHash)).toBe(true);
    expect(retainsAsset(vfs, answerHash)).toBe(true);
    expect(vfs.pluck<string>("SELECT document_json FROM qbank_papers WHERE id = 'paper-corrupt'"))
      .toBe('{"answers":[broken');
  });

  it('debug_get_database_stats isolates malformed chat_history JSON and counts 8.5 MiB and subsequent rows', async () => {
    const mistakes = storage.database('mistakes');
    mistakes.exec('DROP TABLE IF EXISTS mistakes');
    mistakes.exec('CREATE TABLE mistakes (id TEXT PRIMARY KEY, chat_history TEXT)');

    const largeChat = buildLargeChatHistoryJson(GIANT_TARGET_BYTES);
    mistakes.run(
      'INSERT INTO mistakes (id, chat_history) VALUES (?1, ?2)',
      ['m-before', JSON.stringify([{ role: 'user', content: 'hi', timestamp: TS_BASE }])],
    );
    mistakes.run(
      'INSERT INTO mistakes (id, chat_history) VALUES (?1, ?2)',
      ['m-corrupt', '[{"role":"user","content":"unterminated'],
    );
    mistakes.run(
      'INSERT INTO mistakes (id, chat_history) VALUES (?1, ?2)',
      ['m-large', largeChat.serialized],
    );
    mistakes.run(
      'INSERT INTO mistakes (id, chat_history) VALUES (?1, ?2)',
      ['m-after', JSON.stringify([{ role: 'assistant', content: 'done', timestamp: TS_BASE, thinking_content: 'ok' }])],
    );

    const stats = await host.invoke<{
      total_mistakes: number;
      mistakes_with_chat: number;
      total_messages: number;
      messages_with_thinking: number;
    }>('debug_get_database_stats');

    expect(stats.total_mistakes).toBe(4);
    expect(stats.mistakes_with_chat).toBe(3);
    expect(stats.total_messages).toBe(largeChat.messageCount + 2);
    expect(stats.messages_with_thinking).toBe(1);
    expect(mistakes.pluck<string>("SELECT chat_history FROM mistakes WHERE id = 'm-corrupt'"))
      .toBe('[{"role":"user","content":"unterminated');
  });

  it('notes_export isolates malformed locator_json and orphan notes while exporting 8.5 MiB note losslessly and fast', async () => {
    const giantBody = buildLargeMarkdown(GIANT_TARGET_BYTES, 'EXPORT_GIANT');
    const giantSha = sha256Hex(giantBody);

    seedNoteRow(vfs, { id: 'note-before', resourceId: 'res-before', title: 'Before', body: '# Before\nHealthy content', updatedAt: '2026-12-25T10:00:01Z' });
    seedNoteRow(vfs, { id: 'note-giant', resourceId: 'res-giant-exp', title: 'Giant 8.5 MiB', body: giantBody, updatedAt: '2026-12-25T10:00:02Z' });
    seedNoteRow(vfs, { id: 'note-bad-rel', resourceId: 'res-bad-rel', title: 'Bad Relation Note', body: '# Still Valid Body', updatedAt: '2026-12-25T10:00:03Z' });
    seedNoteRow(vfs, { id: 'note-after', resourceId: 'res-after', title: 'After', body: '# After\nTrailing healthy note', updatedAt: '2026-12-25T10:00:04Z' });

    vfs.run(
      `INSERT INTO note_learning_relations (id, note_id, relation_type, resource_id, locator_json, revision, created_at, updated_at)
       VALUES ('rel-good', 'note-bad-rel', 'source', 'res-before', '{"type":"whole"}', 1, ?1, ?1)`,
      [TS_BASE],
    );
    vfs.run(
      `INSERT INTO note_learning_relations (id, note_id, relation_type, resource_id, locator_json, revision, created_at, updated_at)
       VALUES ('rel-broken', 'note-bad-rel', 'source', 'res-before', '{broken-locator-json', 1, ?1, ?1)`,
      [TS_BASE],
    );

    vfs.exec('PRAGMA foreign_keys = OFF');
    vfs.run(
      `INSERT INTO notes (id, resource_id, title, tags, is_favorite, created_at, updated_at, device_id, local_version)
       VALUES ('note-orphan', 'res-missing-999', 'Orphan Note', '[]', 0, ?1, ?1, 'dev-test', 1)`,
      [TS_BASE],
    );
    vfs.exec('PRAGMA foreign_keys = ON');

    const outputZip = join(storage.locations.activeDir, 'resilient-export.zip');
    const started = performance.now();
    const summary = await host.invoke<{ output_path: string; note_count: number; attachment_count: number }>('notes_export', {
      request: { output_path: outputZip, include_versions: false },
    });
    const elapsedMs = performance.now() - started;

    expect(summary.note_count).toBe(4);
    expect(elapsedMs).toBeLessThan(30_000);

    const archive = await JSZip.loadAsync(readFileSync(outputZip));
    const docsIndex = JSON.parse(await archive.file('_versions/documents.json')!.async('string')) as {
      note_files: string[];
    };
    expect(docsIndex.note_files).toHaveLength(4);

    const exportedNotes = await Promise.all(
      docsIndex.note_files.map(async (path) => JSON.parse(await archive.file(path)!.async('string')) as {
        id: string;
        content_md: string;
        relations: Array<{ id: string }>;
      }),
    );
    const byId = new Map(exportedNotes.map((entry) => [entry.id, entry]));

    expect(byId.has('note-before')).toBe(true);
    expect(byId.has('note-after')).toBe(true);
    expect(byId.has('note-orphan')).toBe(false);

    const badRelExport = byId.get('note-bad-rel')!;
    expect(badRelExport.content_md).toBe('# Still Valid Body');
    expect(badRelExport.relations.map((r) => r.id)).toEqual(['rel-good']);

    const giantExport = byId.get('note-giant')!;
    expect(Buffer.byteLength(giantExport.content_md, 'utf8')).toBe(GIANT_TARGET_BYTES);
    expect(sha256Hex(giantExport.content_md)).toBe(giantSha);

    const giantMdName = Object.keys(archive.files).find((name) => name.includes('note-giant') && name.endsWith('.md'));
    expect(giantMdName).toBeDefined();
    const giantMdText = await archive.file(giantMdName!)!.async('string');
    const bodyStart = giantMdText.indexOf('---\n\n');
    expect(bodyStart).toBeGreaterThan(0);
    const exportedMdBody = giantMdText.slice(bodyStart + '---\n\n'.length);
    expect(Buffer.byteLength(exportedMdBody, 'utf8')).toBe(GIANT_TARGET_BYTES);
    expect(sha256Hex(exportedMdBody)).toBe(giantSha);

    // Source database rows remain completely untouched.
    expect(sha256Hex(vfs.pluck<string>("SELECT data FROM resources WHERE id = 'res-giant-exp'") ?? '')).toBe(giantSha);
    expect(vfs.pluck<string>("SELECT locator_json FROM note_learning_relations WHERE id = 'rel-broken'"))
      .toBe('{broken-locator-json');
  });
});

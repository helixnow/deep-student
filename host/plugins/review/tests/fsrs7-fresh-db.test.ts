import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createReviewTrialPlugin } from '../index.ts';
import { FSRS7_VERSION } from '../src/fsrs7.ts';
import { mistakesFixture } from './storage.ts';

const fixtures: ReturnType<typeof mistakesFixture>[] = [];
const hosts: Awaited<ReturnType<typeof createTestHost>>[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  for (const fixture of fixtures.splice(0)) fixture.dispose();
});

it('fsrs7_first_rate_succeeds_on_freshly_migrated_db_without_runtime_ddl_or_stats_warmup', async () => {
  const fixture = mistakesFixture();
  fixtures.push(fixture);
  const vfs = fixture.storage.database('vfs');
  for (const name of [
    'V20260718__add_mastery_tables.sql',
    'V20260719__mastery_events_signal.sql',
    'V20260720__mastery_events_sync.sql',
    'V20260909__mastery_events_insight_source.sql',
    'V20261125__mastery_states_lifecycle.sql',
  ]) {
    vfs.exec(readFileSync(`resources/app/migrations/vfs/${name}`, 'utf8'));
  }

  // Mount FSRS-7 trial plugin on a freshly migrated database (zero runtime DDL calls).
  const host = await createTestHost({
    plugins: [createReviewTrialPlugin()],
    provide: { storage: fixture.storage },
  });
  hosts.push(host);

  fixture.db.run(
    `INSERT INTO document_tasks (
      id, document_id, original_document_name, segment_index,
      content_segment, status, anki_generation_options_json
    ) VALUES ('task-fsrs7-fresh', 'doc-fsrs7-fresh', 'fresh.md', 0, 'segment', 'Completed', '{}')`,
  );
  fixture.db.run(
    `INSERT INTO anki_cards (
      id, task_id, front, back, source_type, source_id
    ) VALUES ('card-fsrs7-fresh', 'task-fsrs7-fresh', 'Q-fresh', 'A-fresh', 'document', 'doc-fsrs7-fresh')`,
  );

  const enqueued = await host.invoke<{ states: Array<{ id: string }> }>(
    'fsrs_enqueue_cards',
    { ankiCardIds: ['card-fsrs7-fresh'] },
  );
  const stateId = enqueued.states[0]!.id;

  // First FSRS-7 rating directly on the fresh DB without calling fsrs_get_stats / memory overview first.
  const firstRated = await host.invoke<{
    logId: string;
    cardState: { id: string; fsrsParamsVersion: string | null };
  }>('fsrs_rate', {
    cardStateId: stateId,
    rating: 3,
    durationMs: 120,
    clientOpId: crypto.randomUUID(),
  });

  expect(firstRated.cardState.fsrsParamsVersion).toBe(FSRS7_VERSION);

  const memoryRow = fixture.db.get<{ log_id: string; stability_fast: number }>(
    'SELECT log_id, stability_fast FROM fsrs7_log_memory WHERE log_id = ?1',
    [firstRated.logId],
  );
  expect(memoryRow).toBeDefined();
  expect(memoryRow!.stability_fast).toBeGreaterThan(0);

  // Follow-up rating reads fast stability back from fsrs7_log_memory cleanly.
  const secondRated = await host.invoke<{ logId: string }>('fsrs_rate', {
    cardStateId: stateId,
    rating: 4,
    durationMs: 90,
    clientOpId: crypto.randomUUID(),
  });
  expect(secondRated.logId).not.toBe(firstRated.logId);
  expect(
    Number(fixture.db.pluck('SELECT COUNT(*) FROM fsrs7_log_memory')),
  ).toBe(2);
});

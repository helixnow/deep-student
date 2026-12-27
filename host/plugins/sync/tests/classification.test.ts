import { expect, it } from 'vitest';
import {
  checksumTables,
  isExcludedFromChecksum,
  syncClassificationRegistry,
  type TableClassification,
} from '../src/classification.ts';
import { fieldMergeColumnsForTable } from '../src/field-merge.ts';

function find(database: string, tableName: string): TableClassification {
  const entry = syncClassificationRegistry().find(
    candidate => candidate.database === database && candidate.table_name === tableName,
  );
  expect(entry, `${database}.${tableName} classification`).toBeDefined();
  return entry as TableClassification;
}

it('vfs_profile_ledger_is_rebuilt_locally_and_excluded_from_row_sync', () => {
  const profile = find('vfs', 'vfs_index_profiles');
  expect(profile.category).toBe('DerivedRebuild');
  expect(isExcludedFromChecksum('vfs', 'vfs_index_profiles')).toBe(true);
  expect(checksumTables('vfs').some(entry => entry.table_name === 'vfs_index_profiles')).toBe(false);
});

it('td02_completed_pomodoros_registered_as_derived_cache_of_pomodoro_records', () => {
  const todo = find('vfs', 'todo_items');
  expect(todo.merge_notes).toContain('completed_pomodoros');
  expect(todo.merge_notes).toContain('derived cache');
  expect(todo.merge_notes).toContain('pomodoro_records');

  const records = find('vfs', 'pomodoro_records');
  expect(records.category).toBe('RowSync');
  expect(records.merge_notes).toContain('fact table');

  expect(fieldMergeColumnsForTable('todo_items')).not.toContain('completed_pomodoros');
});

it('anki_cards_export_receipt_columns_are_registered_as_row_level_lww', () => {
  const entry = find('mistakes', 'anki_cards');
  expect(entry.category).toBe('RowSync');
  expect(entry.conflict_policy).toBe('FieldMerge');
  for (const column of ['anki_note_id', 'export_status', 'last_exported_at', 'content_hash']) {
    expect(entry.merge_notes, `anki_cards merge_notes must document receipt column ${column}`).toContain(column);
  }
  expect(entry.merge_notes).toContain('row-level LWW');
});

it('[P2-4] chat_v2_compaction_memory_flushes is registered as LocalRuntime / NoConflict and excluded from checksum', () => {
  const entry = find('chat_v2', 'chat_v2_compaction_memory_flushes');
  expect(entry.category).toBe('LocalRuntime');
  expect(entry.conflict_policy).toBe('NoConflict');
  expect(isExcludedFromChecksum('chat_v2', 'chat_v2_compaction_memory_flushes')).toBe(true);
  expect(checksumTables('chat_v2').some(candidate => candidate.table_name === 'chat_v2_compaction_memory_flushes')).toBe(false);
});

it('keeps local operation receipts out of VFS row sync and checksums', () => {
  for (const table of ['sprint_operations', 'qbank_answer_receipts']) {
    expect(find('vfs', table).category).toBe('LocalRuntime');
    expect(isExcludedFromChecksum('vfs', table)).toBe(true);
    expect(checksumTables('vfs').some(entry => entry.table_name === table)).toBe(false);
  }
});

it('keeps both chat indexes and the pending backfill out of sync', () => {
  for (const table of ['chat_v2_content_fts', 'chat_v2_short_fts', 'chat_v2_search_docs']) {
    expect(find('chat_v2', table).category).toBe('DerivedRebuild');
    expect(isExcludedFromChecksum('chat_v2', table)).toBe(true);
    expect(checksumTables('chat_v2').some(entry => entry.table_name === table)).toBe(false);
  }
});

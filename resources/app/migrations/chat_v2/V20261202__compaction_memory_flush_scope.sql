-- Persist originating Study Space scope provenance on compaction memory-flush ledger rows.
-- Safe both when the ledger was already lazily created by older builds and on fresh databases.

CREATE TABLE IF NOT EXISTS chat_v2_compaction_memory_flushes (
    segment_id           TEXT PRIMARY KEY,
    compaction_id        TEXT NOT NULL,
    session_id           TEXT NOT NULL,
    segment_ordinal      INTEGER NOT NULL DEFAULT 0,
    segment_text         TEXT NOT NULL,
    extraction_json      TEXT,
    facts_completed      INTEGER NOT NULL DEFAULT 0,
    activities_completed INTEGER NOT NULL DEFAULT 0,
    status               TEXT NOT NULL DEFAULT 'pending'
                         CHECK(status IN ('pending', 'processing', 'completed', 'skipped')),
    lease_owner          TEXT,
    lease_expires_at     INTEGER,
    last_error           TEXT,
    attempt_count        INTEGER NOT NULL DEFAULT 0,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    completed_at         INTEGER,
    FOREIGN KEY(compaction_id) REFERENCES chat_v2_compactions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_v2_compaction_memory_flush_pending
    ON chat_v2_compaction_memory_flushes(session_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_chat_v2_compaction_memory_flush_compaction
    ON chat_v2_compaction_memory_flushes(compaction_id);

CREATE INDEX IF NOT EXISTS idx_chat_v2_compaction_memory_flush_order
    ON chat_v2_compaction_memory_flushes(session_id, created_at, compaction_id, segment_ordinal, status);

ALTER TABLE chat_v2_compaction_memory_flushes ADD COLUMN space_id TEXT;
ALTER TABLE chat_v2_compaction_memory_flushes ADD COLUMN namespace_folder_id TEXT;
ALTER TABLE chat_v2_compaction_memory_flushes ADD COLUMN memory_scope TEXT;
ALTER TABLE chat_v2_compaction_memory_flushes ADD COLUMN scope_status TEXT;

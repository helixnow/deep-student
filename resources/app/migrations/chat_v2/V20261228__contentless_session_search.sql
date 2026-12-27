-- @danger-ack: drop_table reason="Rebuild only derived search data from the intact source blocks."
-- Derived indexes only. Block IDs survive VACUUM, unlike the implicit rowids
-- of chat_v2_blocks. Backfill is resumable without a timestamp watermark.
DROP TRIGGER IF EXISTS trg_blocks_fts_ai;
DROP TRIGGER IF EXISTS trg_blocks_fts_au;
DROP TRIGGER IF EXISTS trg_blocks_fts_au_clear;
DROP TRIGGER IF EXISTS trg_blocks_fts_ad;
DROP TRIGGER IF EXISTS trg_search_docs_ad;
DROP TABLE IF EXISTS chat_v2_content_fts;
DROP TABLE IF EXISTS chat_v2_short_fts;
DROP TABLE IF EXISTS chat_v2_search_docs;

CREATE VIRTUAL TABLE chat_v2_content_fts USING fts5(
    content, content='', contentless_delete=1, tokenize='trigram'
);
CREATE VIRTUAL TABLE chat_v2_short_fts USING fts5(
    pairs, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0', detail=none
);
CREATE TABLE chat_v2_search_docs (
    docid INTEGER PRIMARY KEY,
    block_id TEXT NOT NULL UNIQUE,
    dirty INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1))
);
CREATE INDEX idx_chat_v2_search_pending ON chat_v2_search_docs(docid) WHERE dirty = 1;

-- Preserve the legacy rowid mapping and readable trigram postings at the
-- migration boundary. The first search replaces these raw terms in batches
-- with the Unicode fold and short tokens. Never copy stale legacy postings.
INSERT INTO chat_v2_search_docs(docid, block_id)
SELECT rowid, id FROM chat_v2_blocks WHERE deleted_at IS NULL AND content IS NOT NULL
    AND content != '' AND block_type IN ('content', 'thinking');

INSERT INTO chat_v2_content_fts(rowid, content)
SELECT d.docid, b.content FROM chat_v2_search_docs d JOIN chat_v2_blocks b ON b.id = d.block_id;

-- A pending document can already have a posting from the initial migration.
CREATE TRIGGER trg_search_docs_ad AFTER DELETE ON chat_v2_search_docs
BEGIN
    DELETE FROM chat_v2_content_fts WHERE rowid = OLD.docid;
    DELETE FROM chat_v2_short_fts WHERE rowid = OLD.docid;
END;

-- INSERT OR REPLACE need not run the implicit delete trigger. Retire the
-- previous mapping before accepting the replacement, even when it is a tool.
CREATE TRIGGER trg_blocks_fts_ai AFTER INSERT ON chat_v2_blocks
BEGIN
    DELETE FROM chat_v2_search_docs WHERE block_id = NEW.id;
    INSERT INTO chat_v2_search_docs(block_id)
    SELECT NEW.id WHERE NEW.deleted_at IS NULL AND NEW.content IS NOT NULL
        AND NEW.content != '' AND NEW.block_type IN ('content', 'thinking');
END;

CREATE TRIGGER trg_blocks_fts_au AFTER UPDATE OF id, content, block_type, deleted_at ON chat_v2_blocks
WHEN OLD.content IS NOT NEW.content OR OLD.block_type IS NOT NEW.block_type
    OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.id IS NOT NEW.id
BEGIN
    DELETE FROM chat_v2_search_docs WHERE block_id IN (OLD.id, NEW.id);
    INSERT INTO chat_v2_search_docs(block_id)
    SELECT NEW.id WHERE NEW.deleted_at IS NULL AND NEW.content IS NOT NULL
        AND NEW.content != '' AND NEW.block_type IN ('content', 'thinking');
END;

CREATE TRIGGER trg_blocks_fts_ad AFTER DELETE ON chat_v2_blocks
BEGIN
    DELETE FROM chat_v2_search_docs WHERE block_id = OLD.id;
END;

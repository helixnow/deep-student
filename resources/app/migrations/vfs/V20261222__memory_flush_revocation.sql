-- Remember an observed revocation for legacy queue entries without a policy stamp.
-- New stamped entries are compared against the actual authorization generation.
INSERT OR IGNORE INTO memory_write_guards (guard_key, fingerprint, expires_at)
SELECT 'flush_revoked', '1', NULL WHERE EXISTS (
    SELECT 1 FROM memory_config WHERE (key = 'privacy_mode' AND value != 'false')
        OR (key = 'auto_extract_frequency' AND value = 'off')
);
CREATE TRIGGER IF NOT EXISTS memory_flush_revocation_insert AFTER INSERT ON memory_config
WHEN (NEW.key = 'privacy_mode' AND NEW.value != 'false')
    OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off')
BEGIN
    INSERT OR IGNORE INTO memory_write_guards VALUES ('flush_revoked', '1', NULL);
END;
CREATE TRIGGER IF NOT EXISTS memory_flush_revocation_update AFTER UPDATE ON memory_config
WHEN (NEW.key = 'privacy_mode' AND NEW.value != 'false')
    OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off')
BEGIN
    INSERT OR IGNORE INTO memory_write_guards VALUES ('flush_revoked', '1', NULL);
END;

-- Monotonic local sequence for in-flight work. A row per changed object,
-- no copy of the title or text, no wall clock or device synchronization.
INSERT OR IGNORE INTO memory_write_guards VALUES ('mutation_epoch', '1', NULL);

CREATE TRIGGER IF NOT EXISTS memory_flush_note_changed BEFORE UPDATE OF title, resource_id, deleted_at ON notes
WHEN (NEW.title IS NOT OLD.title OR NEW.resource_id IS NOT OLD.resource_id OR NEW.deleted_at IS NOT OLD.deleted_at) AND substr(OLD.title,1,2) != '__' AND (
    EXISTS (SELECT 1 FROM memory_write_guards WHERE guard_key='note:' || OLD.id)
    OR EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT folder_id FROM folder_items WHERE item_id=OLD.id AND item_type='note'
            UNION
            SELECT f.parent_id FROM folders f JOIN ancestors a ON a.id=f.id WHERE f.parent_id IS NOT NULL
        )
        SELECT 1 FROM ancestors WHERE id = (SELECT value FROM memory_config WHERE key='memory_root_folder_id')
            OR id IN (SELECT memory_folder_id FROM vfs_study_space_profiles WHERE deleted_at IS NULL)
    )
)
BEGIN
    UPDATE memory_write_guards SET fingerprint=CAST(fingerprint AS INTEGER)+1 WHERE guard_key='mutation_epoch';
    INSERT INTO memory_write_guards (guard_key, fingerprint)
      SELECT CASE WHEN NEW.title IS NOT OLD.title THEN 'mutation_lost' ELSE 'mutation:' || OLD.id END, fingerprint FROM memory_write_guards WHERE guard_key='mutation_epoch'
      ON CONFLICT(guard_key) DO UPDATE SET fingerprint=excluded.fingerprint;
END;

CREATE TRIGGER IF NOT EXISTS memory_flush_note_removed BEFORE DELETE ON notes
WHEN 1 AND substr(OLD.title,1,2) != '__' AND (
    EXISTS (SELECT 1 FROM memory_write_guards WHERE guard_key='note:' || OLD.id)
    OR EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT folder_id FROM folder_items WHERE item_id=OLD.id AND item_type='note'
            UNION
            SELECT f.parent_id FROM folders f JOIN ancestors a ON a.id=f.id WHERE f.parent_id IS NOT NULL
        )
        SELECT 1 FROM ancestors WHERE id = (SELECT value FROM memory_config WHERE key='memory_root_folder_id')
            OR id IN (SELECT memory_folder_id FROM vfs_study_space_profiles WHERE deleted_at IS NULL)
    )
)
BEGIN
    UPDATE memory_write_guards SET fingerprint=CAST(fingerprint AS INTEGER)+1 WHERE guard_key='mutation_epoch';
    INSERT INTO memory_write_guards (guard_key, fingerprint)
      SELECT 'mutation_lost', fingerprint FROM memory_write_guards WHERE guard_key='mutation_epoch'
      ON CONFLICT(guard_key) DO UPDATE SET fingerprint=excluded.fingerprint;
END;

-- Creation is observed only once the note has a real memory owner. Sequence 0
-- is reserved for legacy jobs which had no creation watermark.
CREATE TRIGGER IF NOT EXISTS memory_flush_note_attached AFTER INSERT ON folder_items
WHEN NEW.item_type='note' AND NEW.deleted_at IS NULL AND NEW.folder_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM notes WHERE id=NEW.item_id AND substr(title,1,2) != '__')
    AND EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT NEW.folder_id
            UNION
            SELECT f.parent_id FROM folders f JOIN ancestors a ON a.id=f.id WHERE f.parent_id IS NOT NULL
        )
        SELECT 1 FROM ancestors WHERE id = (SELECT value FROM memory_config WHERE key='memory_root_folder_id')
            OR id IN (SELECT memory_folder_id FROM vfs_study_space_profiles WHERE deleted_at IS NULL)
    )
BEGIN
    UPDATE memory_write_guards SET fingerprint=CAST(fingerprint AS INTEGER)+1 WHERE guard_key='mutation_epoch';
    INSERT INTO memory_write_guards (guard_key, fingerprint)
      SELECT 'creation:' || NEW.item_id, fingerprint FROM memory_write_guards WHERE guard_key='mutation_epoch'
      ON CONFLICT(guard_key) DO UPDATE SET fingerprint=excluded.fingerprint;
END;

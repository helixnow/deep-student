-- Device-local fencing tokens, never raw messages, model prompts, or note text.
-- A watched note receives a new incarnation even if its ID and timestamps are reused.
CREATE TABLE IF NOT EXISTS memory_write_guards (
    guard_key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memory_write_guard_expiry
    ON memory_write_guards(expires_at) WHERE expires_at IS NOT NULL;
INSERT OR IGNORE INTO memory_write_guards VALUES ('authority', lower(hex(randomblob(16))), NULL);

CREATE TRIGGER IF NOT EXISTS memory_guard_note_replaced AFTER INSERT ON notes
BEGIN
    DELETE FROM memory_write_guards WHERE guard_key = 'note:' || NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS memory_guard_note_deleted AFTER DELETE ON notes
BEGIN
    DELETE FROM memory_write_guards WHERE guard_key = 'note:' || OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS memory_guard_note_visibility AFTER UPDATE OF deleted_at ON notes
WHEN NEW.deleted_at IS NOT OLD.deleted_at
BEGIN
    DELETE FROM memory_write_guards WHERE guard_key = 'note:' || OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS memory_guard_memory_config_insert AFTER INSERT ON memory_config
WHEN NEW.key IN ('auto_extract_frequency','privacy_mode','memory_root_folder_id','default_category','auto_create_subfolders')
BEGIN
    UPDATE memory_write_guards SET fingerprint = lower(hex(randomblob(16))) WHERE guard_key = 'authority';
    UPDATE memory_write_idempotency SET reason = 'revoked', event = 'EXTRACTION_EXPIRED'
    WHERE event IN ('EXTRACTION_PENDING', 'EXTRACTION_BOUND') AND idempotency_key GLOB 'auto_extract_v2:*'
      AND ((NEW.key = 'privacy_mode' AND NEW.value != 'false')
        OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off'));
    DELETE FROM memory_write_idempotency
    WHERE (idempotency_key GLOB 'auto_extract_v2:*:fact:*' OR idempotency_key GLOB 'auto_extract_v2:*:lease')
      AND ((NEW.key = 'privacy_mode' AND NEW.value != 'false')
        OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off'));
END;

CREATE TRIGGER IF NOT EXISTS memory_guard_memory_config_update AFTER UPDATE ON memory_config
WHEN (NEW.key IN ('auto_extract_frequency','privacy_mode','memory_root_folder_id','default_category','auto_create_subfolders') OR OLD.key IN ('auto_extract_frequency','privacy_mode','memory_root_folder_id','default_category','auto_create_subfolders'))
BEGIN
    UPDATE memory_write_guards SET fingerprint = lower(hex(randomblob(16))) WHERE guard_key = 'authority';
    UPDATE memory_write_idempotency SET reason = 'revoked', event = 'EXTRACTION_EXPIRED'
    WHERE event IN ('EXTRACTION_PENDING', 'EXTRACTION_BOUND') AND idempotency_key GLOB 'auto_extract_v2:*'
      AND ((NEW.key = 'privacy_mode' AND NEW.value != 'false')
        OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off'));
    DELETE FROM memory_write_idempotency
    WHERE (idempotency_key GLOB 'auto_extract_v2:*:fact:*' OR idempotency_key GLOB 'auto_extract_v2:*:lease')
      AND ((NEW.key = 'privacy_mode' AND NEW.value != 'false')
        OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off'));
END;

CREATE TRIGGER IF NOT EXISTS memory_guard_memory_config_delete AFTER DELETE ON memory_config
WHEN OLD.key IN ('auto_extract_frequency','privacy_mode','memory_root_folder_id','default_category','auto_create_subfolders')
BEGIN
    UPDATE memory_write_guards SET fingerprint = lower(hex(randomblob(16))) WHERE guard_key = 'authority';
END;

CREATE TRIGGER IF NOT EXISTS memory_guard_vfs_study_space_profiles_insert AFTER INSERT ON vfs_study_space_profiles
WHEN NEW.memory_folder_id IS NOT NULL
BEGIN
    INSERT OR REPLACE INTO memory_write_guards VALUES ('space:' || NEW.space_id, lower(hex(randomblob(16))), NULL);
END;

CREATE TRIGGER IF NOT EXISTS memory_guard_vfs_study_space_profiles_update AFTER UPDATE ON vfs_study_space_profiles
WHEN NEW.memory_folder_id IS NOT OLD.memory_folder_id OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.root_folder_id IS NOT OLD.root_folder_id OR NEW.memory_scope IS NOT OLD.memory_scope
BEGIN
    INSERT OR REPLACE INTO memory_write_guards VALUES ('space:' || NEW.space_id, lower(hex(randomblob(16))), NULL);
END;

CREATE TRIGGER IF NOT EXISTS memory_guard_vfs_study_space_profiles_delete AFTER DELETE ON vfs_study_space_profiles
WHEN OLD.memory_folder_id IS NOT NULL
BEGIN
    INSERT OR REPLACE INTO memory_write_guards VALUES ('space:' || OLD.space_id, lower(hex(randomblob(16))), NULL);
END;

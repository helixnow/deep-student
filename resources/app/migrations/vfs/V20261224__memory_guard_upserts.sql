-- An outer write's conflict policy overrides OR REPLACE / OR IGNORE in
-- triggers. Use explicit UPSERTs so a second archive, restore, or privacy
-- change rotates the grant or preserves the revocation without aborting.
DROP TRIGGER IF EXISTS memory_guard_vfs_study_space_profiles_insert;
DROP TRIGGER IF EXISTS memory_guard_vfs_study_space_profiles_update;
DROP TRIGGER IF EXISTS memory_guard_vfs_study_space_profiles_delete;
DROP TRIGGER IF EXISTS memory_flush_revocation_insert;
DROP TRIGGER IF EXISTS memory_flush_revocation_update;

CREATE TRIGGER memory_guard_vfs_study_space_profiles_insert AFTER INSERT ON vfs_study_space_profiles
WHEN NEW.memory_folder_id IS NOT NULL
BEGIN
    INSERT INTO memory_write_guards VALUES ('space:' || NEW.space_id, lower(hex(randomblob(16))), NULL)
    ON CONFLICT(guard_key) DO UPDATE SET fingerprint=excluded.fingerprint, expires_at=NULL;
END;

CREATE TRIGGER memory_guard_vfs_study_space_profiles_update AFTER UPDATE ON vfs_study_space_profiles
WHEN NEW.memory_folder_id IS NOT OLD.memory_folder_id OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.root_folder_id IS NOT OLD.root_folder_id OR NEW.memory_scope IS NOT OLD.memory_scope
BEGIN
    INSERT INTO memory_write_guards VALUES ('space:' || NEW.space_id, lower(hex(randomblob(16))), NULL)
    ON CONFLICT(guard_key) DO UPDATE SET fingerprint=excluded.fingerprint, expires_at=NULL;
END;

CREATE TRIGGER memory_guard_vfs_study_space_profiles_delete AFTER DELETE ON vfs_study_space_profiles
WHEN OLD.memory_folder_id IS NOT NULL
BEGIN
    INSERT INTO memory_write_guards VALUES ('space:' || OLD.space_id, lower(hex(randomblob(16))), NULL)
    ON CONFLICT(guard_key) DO UPDATE SET fingerprint=excluded.fingerprint, expires_at=NULL;
END;

CREATE TRIGGER memory_flush_revocation_insert AFTER INSERT ON memory_config
WHEN (NEW.key = 'privacy_mode' AND NEW.value != 'false')
    OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off')
BEGIN
    INSERT INTO memory_write_guards VALUES ('flush_revoked', '1', NULL)
    ON CONFLICT(guard_key) DO NOTHING;
END;
CREATE TRIGGER memory_flush_revocation_update AFTER UPDATE ON memory_config
WHEN (NEW.key = 'privacy_mode' AND NEW.value != 'false')
    OR (NEW.key = 'auto_extract_frequency' AND NEW.value = 'off')
BEGIN
    INSERT INTO memory_write_guards VALUES ('flush_revoked', '1', NULL)
    ON CONFLICT(guard_key) DO NOTHING;
END;

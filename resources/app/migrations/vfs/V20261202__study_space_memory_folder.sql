-- Bind each Study Space profile to an explicit physical memory folder ID (provisioned on first write).
-- Empty namespaces do not create folders on read; folder renames and duplicate space names preserve binding.

ALTER TABLE vfs_study_space_profiles ADD COLUMN memory_folder_id TEXT;

-- @danger-ack: unique_constraint reason="Active study space memory folder binding is 1:1 per non-deleted space profile where memory_folder_id IS NOT NULL"
CREATE UNIQUE INDEX IF NOT EXISTS idx_vfs_study_space_profiles_memory_folder_unique
    ON vfs_study_space_profiles(memory_folder_id)
    WHERE deleted_at IS NULL AND memory_folder_id IS NOT NULL;

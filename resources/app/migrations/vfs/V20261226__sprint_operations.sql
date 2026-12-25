-- Local recovery markers. Each operation commits with the VFS rows it describes.
-- They must survive a progress reset and are independent of the synced session receipt.
CREATE TABLE IF NOT EXISTS sprint_operations (
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('question', 'review', 'time')),
    result_json TEXT NOT NULL CHECK (json_valid(result_json)),
    PRIMARY KEY (operation_id, kind)
) WITHOUT ROWID;

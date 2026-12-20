-- Each FSRS-7 fast-stability value belongs to exactly one review log.
-- Publish existing values as well as ratings made after this migration.
CREATE TRIGGER IF NOT EXISTS trg__change_log_fsrs7_log_memory_insert
AFTER INSERT ON fsrs7_log_memory
BEGIN
    INSERT INTO __change_log (table_name, record_id, operation)
    VALUES ('fsrs7_log_memory', NEW.log_id, 'INSERT');
END;

CREATE TRIGGER IF NOT EXISTS trg__change_log_fsrs7_log_memory_update
AFTER UPDATE ON fsrs7_log_memory
BEGIN
    INSERT INTO __change_log (table_name, record_id, operation)
    SELECT 'fsrs7_log_memory', OLD.log_id, 'DELETE' WHERE OLD.log_id IS NOT NEW.log_id;
    INSERT INTO __change_log (table_name, record_id, operation)
    VALUES ('fsrs7_log_memory', NEW.log_id,
            CASE WHEN OLD.log_id IS NEW.log_id THEN 'UPDATE' ELSE 'INSERT' END);
END;

CREATE TRIGGER IF NOT EXISTS trg__change_log_fsrs7_log_memory_delete
AFTER DELETE ON fsrs7_log_memory
BEGIN
    INSERT INTO __change_log (table_name, record_id, operation)
    VALUES ('fsrs7_log_memory', OLD.log_id, 'DELETE');
END;

INSERT INTO __change_log (table_name, record_id, operation, changed_at)
SELECT 'fsrs7_log_memory', m.log_id, 'INSERT', COALESCE(l.created_at, datetime(l.review_ms / 1000, 'unixepoch'), datetime('now'))
FROM fsrs7_log_memory m JOIN fsrs_review_logs l ON l.id = m.log_id
WHERE NOT EXISTS (
    SELECT 1 FROM __change_log c
    WHERE c.table_name = 'fsrs7_log_memory' AND c.record_id = m.log_id
);

-- Preserve the old spelling for simple keys. Structured keys contain no literal
-- colon, so they cannot be mistaken for any ID produced by the old triggers.

-- A single split is exact. With multiple splits, recover a unique absent
-- key for a delete only if subsequent journal entries cannot change the
-- inference. A legacy UPDATE can change the primary key, just like an INSERT.
-- Keep ambiguous writes in the journal so collection can export all live matches.
WITH RECURSIVE splits(id, legacy_id, operation, sep) AS (
    SELECT id, record_id, operation, instr(record_id, ':')
    FROM __change_log
    WHERE table_name = 'review_session_mistakes' AND sync_version = 0
      AND instr(record_id, ':') > 0
      AND (instr(substr(record_id, instr(record_id, ':') + 1), ':') > 0
           OR instr(substr(record_id, 1, instr(record_id, ':') - 1), '[') > 0
           OR instr(substr(record_id, 1, instr(record_id, ':') - 1), '{') > 0)
    UNION ALL
    SELECT id, legacy_id, operation, sep + instr(substr(legacy_id, sep + 1), ':')
    FROM splits WHERE instr(substr(legacy_id, sep + 1), ':') > 0
), keys AS (
    SELECT id, legacy_id, operation, substr(legacy_id, 1, sep - 1) AS session_id,
           substr(legacy_id, sep + 1) AS mistake_id
    FROM splits
), recovered AS (
    SELECT key.id, replace(json_array(key.session_id, key.mistake_id), ':', '\u003a') AS record_id
    FROM keys AS key
    WHERE instr(substr(key.legacy_id, instr(key.legacy_id, ':') + 1), ':') = 0
       OR (key.operation = 'DELETE' AND NOT EXISTS (
        SELECT 1 FROM review_session_mistakes AS live
        WHERE live.session_id = key.session_id AND live.mistake_id = key.mistake_id
      ) AND NOT EXISTS (
        SELECT 1 FROM __change_log AS later
        WHERE later.table_name = 'review_session_mistakes' AND later.record_id = key.legacy_id
          AND later.id > key.id AND later.operation IN ('INSERT', 'UPDATE')
      ))
    GROUP BY key.id
    HAVING count(*) = 1
)
UPDATE __change_log
SET record_id = recovered.record_id
FROM recovered
WHERE __change_log.id = recovered.id;

DROP TRIGGER IF EXISTS trg__change_log_review_session_mistakes_insert;
DROP TRIGGER IF EXISTS trg__change_log_review_session_mistakes_update;
DROP TRIGGER IF EXISTS trg__change_log_review_session_mistakes_delete;

CREATE TRIGGER trg__change_log_review_session_mistakes_insert
AFTER INSERT ON review_session_mistakes
BEGIN
    INSERT INTO __change_log (table_name, record_id, operation)
    VALUES ('review_session_mistakes', CASE WHEN instr(NEW.session_id, ':') + instr(NEW.mistake_id, ':')
                       + instr(NEW.session_id, '[') + instr(NEW.session_id, '{') = 0
             THEN NEW.session_id || ':' || NEW.mistake_id
             ELSE replace(json_array(NEW.session_id, NEW.mistake_id), ':', '\u003a') END, 'INSERT');
END;

CREATE TRIGGER trg__change_log_review_session_mistakes_update
AFTER UPDATE ON review_session_mistakes
BEGIN
    INSERT INTO __change_log (table_name, record_id, operation)
    SELECT 'review_session_mistakes', CASE WHEN instr(OLD.session_id, ':') + instr(OLD.mistake_id, ':')
                       + instr(OLD.session_id, '[') + instr(OLD.session_id, '{') = 0
             THEN OLD.session_id || ':' || OLD.mistake_id
             ELSE replace(json_array(OLD.session_id, OLD.mistake_id), ':', '\u003a') END, 'DELETE'
    WHERE OLD.session_id IS NOT NEW.session_id OR OLD.mistake_id IS NOT NEW.mistake_id;

    INSERT INTO __change_log (table_name, record_id, operation)
    VALUES (
        'review_session_mistakes', CASE WHEN instr(NEW.session_id, ':') + instr(NEW.mistake_id, ':')
                       + instr(NEW.session_id, '[') + instr(NEW.session_id, '{') = 0
             THEN NEW.session_id || ':' || NEW.mistake_id
             ELSE replace(json_array(NEW.session_id, NEW.mistake_id), ':', '\u003a') END,
        CASE WHEN OLD.session_id IS NEW.session_id AND OLD.mistake_id IS NEW.mistake_id THEN 'UPDATE' ELSE 'INSERT' END
    );
END;

CREATE TRIGGER trg__change_log_review_session_mistakes_delete
AFTER DELETE ON review_session_mistakes
BEGIN
    INSERT INTO __change_log (table_name, record_id, operation)
    VALUES ('review_session_mistakes', CASE WHEN instr(OLD.session_id, ':') + instr(OLD.mistake_id, ':')
                       + instr(OLD.session_id, '[') + instr(OLD.session_id, '{') = 0
             THEN OLD.session_id || ':' || OLD.mistake_id
             ELSE replace(json_array(OLD.session_id, OLD.mistake_id), ':', '\u003a') END, 'DELETE');
END;

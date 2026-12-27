-- Existing goals keep their counters and the previous 20-turn limit.
-- @danger-ack: add_not_null_column reason="Constant defaults cover existing rows and legacy inserts."
ALTER TABLE chat_v2_goals ADD COLUMN revision INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(revision) = 'integer' AND revision >= 0);
ALTER TABLE chat_v2_goals ADD COLUMN max_continuations INTEGER NOT NULL DEFAULT 20
    CHECK (typeof(max_continuations) = 'integer' AND max_continuations BETWEEN 0 AND 20);
ALTER TABLE chat_v2_goals ADD COLUMN blocked_reason_json TEXT
    CHECK (blocked_reason_json IS NULL OR json_valid(blocked_reason_json));

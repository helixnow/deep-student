-- Per-device replay identity for answer submission and correction commands.
CREATE TABLE IF NOT EXISTS qbank_answer_receipts (
    scope_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    submission_id TEXT,
    is_correct INTEGER CHECK (is_correct IN (0, 1)),
    PRIMARY KEY (scope_id, request_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_qbank_answer_receipts_submission
    ON qbank_answer_receipts(submission_id);

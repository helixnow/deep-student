-- FSRS-7 fast-stability memory log table (previously created ad-hoc at runtime by review trial plugin)
CREATE TABLE IF NOT EXISTS fsrs7_log_memory (
  log_id TEXT PRIMARY KEY REFERENCES fsrs_review_logs(id) ON DELETE CASCADE,
  stability_fast REAL NOT NULL CHECK (stability_fast > 0)
);

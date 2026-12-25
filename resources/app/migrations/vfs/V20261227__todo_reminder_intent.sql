-- One register keeps the mode and its value together across per-column sync.
-- NULL preserves legacy rows. The reminder clock remains readable by older clients.
ALTER TABLE todo_items ADD COLUMN reminder_intent TEXT;

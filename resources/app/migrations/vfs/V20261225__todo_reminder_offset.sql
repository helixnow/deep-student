-- A local clock time alone cannot distinguish the two occurrences of a repeated hour.
-- Existing reminders have no recorded offset and retain their original interpretation.
ALTER TABLE todo_items ADD COLUMN reminder_offset_minutes INTEGER;

-- Device-local learning conclusions. Text of sources is never copied to edges.
CREATE TABLE IF NOT EXISTS study_claims (
    id TEXT PRIMARY KEY NOT NULL,
    scope_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('goal','observation','method','plan')),
    body TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    state TEXT NOT NULL CHECK(state IN ('active','review','withdrawn')),
    expires_at INTEGER,
    updated_at INTEGER NOT NULL,
    author_session TEXT NOT NULL,
    author_message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_study_scope ON study_claims(scope_key, state, updated_at DESC, id);
CREATE TABLE IF NOT EXISTS study_claim_edges (
    claim_id TEXT NOT NULL REFERENCES study_claims(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    source_kind TEXT NOT NULL CHECK(source_kind IN ('vfs','memory','event','claim')),
    entity_id TEXT NOT NULL,
    resource_id TEXT,
    revision TEXT NOT NULL,
    locator TEXT NOT NULL,
    PRIMARY KEY(claim_id,position)
);
CREATE INDEX IF NOT EXISTS idx_study_source ON study_claim_edges(source_kind,entity_id);
CREATE INDEX IF NOT EXISTS idx_study_resource ON study_claim_edges(resource_id);
-- A version change invalidates all downstream sections, even when SQLite
-- recursive triggers are off. UNION bounds traversal in corrupt/cyclic data.
CREATE TRIGGER IF NOT EXISTS study_claim_invalidate
AFTER UPDATE OF state, revision ON study_claims
WHEN OLD.state = 'active' AND (NEW.state <> OLD.state OR OLD.revision <> NEW.revision)
BEGIN
    UPDATE study_claims SET state='review'
    WHERE state='active' AND id IN (
      WITH RECURSIVE affected(id) AS (
        SELECT claim_id FROM study_claim_edges WHERE source_kind='claim' AND entity_id=OLD.id
        UNION
        SELECT e.claim_id FROM study_claim_edges e JOIN affected a ON e.entity_id=a.id
          WHERE e.source_kind='claim'
      ) SELECT id FROM affected
    );
END;
-- Source invalidation also works when writers bypass the agent.
CREATE TRIGGER IF NOT EXISTS study_source_resources_update
AFTER UPDATE OF hash,deleted_at,source_id ON resources
WHEN OLD.hash IS NOT NEW.hash OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.source_id IS NOT NEW.source_id
BEGIN
    UPDATE study_claims SET state='review' WHERE state='active' AND id IN (
      SELECT claim_id FROM study_claim_edges WHERE resource_id=OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS study_source_resources_delete
AFTER DELETE ON resources
BEGIN
    UPDATE study_claims SET state='review' WHERE state='active' AND id IN (
      SELECT claim_id FROM study_claim_edges WHERE resource_id=OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS study_source_notes_update
AFTER UPDATE OF resource_id,deleted_at,title ON notes
WHEN OLD.resource_id IS NOT NEW.resource_id OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.title IS NOT NEW.title
BEGIN
    UPDATE study_claims SET state='review' WHERE state='active' AND id IN (
      SELECT claim_id FROM study_claim_edges WHERE source_kind IN ('memory','vfs') AND entity_id=OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS study_source_notes_delete
AFTER DELETE ON notes
BEGIN
    UPDATE study_claims SET state='review' WHERE state='active' AND id IN (
      SELECT claim_id FROM study_claim_edges WHERE source_kind IN ('memory','vfs') AND entity_id=OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS study_source_mastery_events_update
AFTER UPDATE OF deleted_at,outcome,item_id,concept_key ON mastery_events
WHEN OLD.deleted_at IS NOT NEW.deleted_at OR OLD.outcome IS NOT NEW.outcome OR OLD.item_id IS NOT NEW.item_id OR OLD.concept_key IS NOT NEW.concept_key
BEGIN
    UPDATE study_claims SET state='review' WHERE state='active' AND id IN (
      SELECT claim_id FROM study_claim_edges WHERE source_kind='event' AND entity_id=OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS study_source_mastery_events_delete
AFTER DELETE ON mastery_events
BEGIN
    UPDATE study_claims SET state='review' WHERE state='active' AND id IN (
      SELECT claim_id FROM study_claim_edges WHERE source_kind='event' AND entity_id=OLD.id);
END;

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../../platform/storage/database.ts';
import { executeSessionListWithDb } from '../../agent-orchestration/api.ts';
import { variantRetryResult } from '../../chat/api.ts';
import { hasBlobReference, hasDeletedAnswerImage, readBlobReferences } from '../repository/blob-references.ts';
import { setRepositoryLogger } from '../repository/logger.ts';

let db: SqliteDatabase;
const hash = 'ab'.repeat(32);
const large = 'x'.repeat(9 * 1024 * 1024) + '末';
const broken = '{"private":';
const quiet = () => {};

beforeEach(() => {
  db = new SqliteDatabase({ name: 'json', path: ':memory:', profile: {} });
  db.exec(`
    CREATE TABLE files(id TEXT PRIMARY KEY, resource_id, blob_hash, compressed_blob_hash, mime_type,
      preview_json, content_hash, sha256, size, deleted_at);
    CREATE TABLE resources(id TEXT PRIMARY KEY, storage_mode, external_hash, data);
    CREATE TABLE vfs_index_units(image_blob_hash, image_mime_type);
    CREATE TABLE exam_sheets(id TEXT PRIMARY KEY, preview_json, import_state_json);
    CREATE TABLE questions(id TEXT PRIMARY KEY, images_json, user_answer);
    CREATE TABLE qbank_materials(id TEXT PRIMARY KEY, images_json);
    CREATE TABLE qbank_sources(id TEXT PRIMARY KEY, descriptor_json);
    CREATE TABLE qbank_import_jobs(id TEXT PRIMARY KEY, status, document_json, metadata_json);
    CREATE TABLE answer_submissions(id TEXT PRIMARY KEY, user_answer);
    CREATE TABLE review_history(id TEXT PRIMARY KEY, user_answer);
    CREATE TABLE qbank_papers(id TEXT PRIMARY KEY, document_json);
    CREATE TABLE qbank_practice_drafts(id TEXT PRIMARY KEY, document_json);
    CREATE TABLE qbank_practice_attempts(id TEXT PRIMARY KEY, document_json);
    CREATE TABLE __file_deletion_journal(target_kind, entity_key, state);
    CREATE TABLE __blob_deletion_queue(hash);
    CREATE TABLE blobs(hash);
    CREATE TABLE chat_v2_sessions(id TEXT PRIMARY KEY, mode DEFAULT 'chat', title, description, summary_hash,
      persist_status DEFAULT 'active', created_at DEFAULT '2026-01-01T00:00:00Z', updated_at, metadata_json, group_id,
      tags_hash, title_locked);
    CREATE TABLE chat_v2_messages(id TEXT PRIMARY KEY, session_id, role, block_ids_json DEFAULT '[]', timestamp,
      persistent_stable_id, parent_id, supersedes, meta_json, attachments_json, active_variant_id, variants_json, shared_context_json);
    CREATE TABLE chat_v2_blocks(id TEXT PRIMARY KEY, message_id, block_type, block_index, content);
  `);
});

afterEach(() => {
  setRepositoryLogger({ debug: quiet, info: quiet, warn: quiet, error: quiet });
  db.close();
});

describe('attachment owners', () => {
  it('keeps references on both sides of a damaged document and inside an encoded answer', () => {
    const warnings: string[] = [];
    setRepositoryLogger({ debug: quiet, info: quiet, error: quiet, warn: message => warnings.push(String(message)) });
    const document = JSON.stringify({
      padding: large, nested: [{ blobHash: hash.toUpperCase(), mime: 'image/jpeg' }],
      answers: { a: broken, b: 'plain text', c: JSON.stringify({ images: [{ hash, mime: 'image/webp' }] }) },
    });
    db.run("INSERT INTO qbank_papers VALUES ('a', ?), ('b', ?), ('c', ?)",
      [JSON.stringify({ blob_hash: hash }), broken, document]);
    expect(readBlobReferences(db, hash)).toEqual({ refCount: 3, mimeType: 'image/webp' });
    expect(warnings).toHaveLength(2);
    expect(warnings.join(' ')).toContain('qbank_papers.document_json');
    expect(warnings.join(' ')).not.toContain('private');
    expect(db.pluck("SELECT document_json FROM qbank_papers WHERE id='b'")).toBe(broken);
    expect(db.pluck("SELECT document_json FROM qbank_papers WHERE id='c'") === document).toBe(true);
    expect(hasBlobReference(db, hash)).toBe(true);
    expect(hasBlobReference(db, 'absent')).toBe(false);
  });

  it('deduplicates previews per page, preserves distinct owners and filters import states and answer types', () => {
    const preview = { pages: [{ blobHash: hash, compressed_blob_hash: hash }, [0, hash, 0, 0, 0, hash]] };
    db.run("INSERT INTO files(id, blob_hash, compressed_blob_hash, preview_json) VALUES ('f', ?1, ?1, ?2)",
      [hash, JSON.stringify(preview)]);
    db.run("INSERT INTO exam_sheets VALUES ('e', ?, ?)", [JSON.stringify([preview.pages]), JSON.stringify({ hash })]);
    const image = JSON.stringify({ hash, blob_hash: hash, content_hash: hash, mime: 'image/png' });
    db.run("INSERT INTO qbank_import_jobs VALUES ('pending','partial',?1,?1), ('done','committed',?1,?1)", [image]);
    db.run("INSERT INTO questions VALUES ('q', ?, ?)", [image, JSON.stringify({ images: [{ hash }] })]);
    db.run("INSERT INTO review_history VALUES ('r', ?)", [JSON.stringify({ type: 'image_answer', images: [{ hash }] })]);
    expect(readBlobReferences(db, hash)).toEqual({ refCount: 11, mimeType: 'image/png' });
  });

  it('checks deleted images only when the answer adds a reference', () => {
    const answer = JSON.stringify({ images: [{ id: 'att_image', hash }] });
    expect(hasDeletedAnswerImage(db, answer)).toBe(true);
    expect(hasDeletedAnswerImage(db, answer, JSON.stringify({ images: [{ hash }] }))).toBe(false);
    db.run('INSERT INTO blobs VALUES (?)', [hash]);
    expect(hasDeletedAnswerImage(db, answer, broken)).toBe(false);
    db.run("INSERT INTO __file_deletion_journal VALUES ('blob', ?, 'prepared')", [hash]);
    expect(hasDeletedAnswerImage(db, answer)).toBe(true);
  });
});

it('applies visibility and malformed metadata isolation before counting and paging sessions', () => {
  const metadata = [null, broken, '{"chatV2Draft":{"hidden":true}}', '{"superagent":false}',
    '{"super_agent":{"hidden":1}}', JSON.stringify({ padding: large, chatV2Draft: { hidden: '1' } }), '{}'];
  metadata.forEach((raw, index) => db.run('INSERT INTO chat_v2_sessions(id,updated_at,metadata_json) VALUES (?,?,?)',
    [String(index), `2026-01-0${7 - index}T00:00:00Z`, raw]));
  expect(executeSessionListWithDb(db, { offset: 1, limit: 1 })).toMatchObject({
    total: 3, hasMore: true, sessions: [{ id: '5' }],
  });
  expect(db.pluck("SELECT metadata_json FROM chat_v2_sessions WHERE id='1'")).toBe(broken);
});

it('isolates an unreadable retry and preserves a large unselected variant and exact numeric metadata', () => {
  const sibling = { id: 'old', modelId: 'm', createdAt: 1, status: 'success', blockIds: [], padding: large };
  const pending = { id: 'new', modelId: 'm', createdAt: 2, status: 'pending', blockIds: [] };
  const original = `{"precision":1E-003,"opaque":${JSON.stringify({ text: '"},{\\' })},${JSON.stringify(sibling).slice(1)}`;
  const versions = `[${original},{"opaque":9007199254740993,${JSON.stringify(pending).slice(1)}]`;
  db.run("INSERT INTO chat_v2_sessions(id) VALUES ('s')");
  db.run(`INSERT INTO chat_v2_messages(id,session_id,role,timestamp,variants_json,meta_json)
    VALUES ('u','s','user',1,NULL,?), ('r','s','assistant',2,?,NULL)`, [broken, versions]);
  const capture = () => variantRetryResult.capture(db, 's', 'r', ['new'], { freshUserId: 'u' });
  expect(capture).toThrow(expect.objectContaining({ kind: 'Validation' }));
  expect(db.pluck("SELECT meta_json FROM chat_v2_messages WHERE id='u'")).toBe(broken);
  db.run("UPDATE chat_v2_messages SET meta_json = ? WHERE id='u'", ['{"canonicalContent":"prompt"}']);
  const reservation = capture();
  variantRetryResult.commit(db, reservation, [{ ...pending, status: 'success' }], [], 'new');
  const saved = db.pluck<string>("SELECT variants_json FROM chat_v2_messages WHERE id='r'")!;
  expect(saved.startsWith(`[${original},`)).toBe(true);
  expect(JSON.parse(saved)[0].padding === large).toBe(true);
  expect(JSON.parse(saved)[1].status).toBe('success');
  expect(saved.includes('"opaque":9007199254740993')).toBe(true);
});

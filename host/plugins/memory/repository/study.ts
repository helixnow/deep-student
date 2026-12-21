import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { defineQuery } from '../../../platform/storage/query.ts';

export type ClaimKind = 'goal' | 'observation' | 'method' | 'plan';
export type StudyRef = {
  source_kind: 'vfs' | 'memory' | 'event' | 'claim';
  entity_id: string;
  resource_id: string | null;
  revision: string;
  locator: string;
};
export type StudyClaim = {
  id: string; scope_key: string; kind: ClaimKind; body: string;
  revision: number; state: 'active' | 'review' | 'withdrawn'; expires_at: number | null;
};
const claim = defineQuery<[string, string], StudyClaim>(
  'SELECT id,scope_key,kind,body,revision,state,expires_at FROM study_claims WHERE scope_key=?1 AND id=?2',
  { name: 'study.get' });
const refs = defineQuery<[string], StudyRef>(
  'SELECT source_kind,entity_id,resource_id,revision,locator FROM study_claim_edges WHERE claim_id=?1 ORDER BY position',
  { name: 'study.refs' });
const catalog = defineQuery<[string, string | null, number, number], StudyClaim>(
  `SELECT id,scope_key,kind,body,revision,state,expires_at FROM study_claims
   WHERE scope_key=?1 AND state!='withdrawn' AND (?2 IS NULL OR kind=?2)
   ORDER BY updated_at DESC,id LIMIT ?3 OFFSET ?4`, { name: 'study.catalog' });
const create = defineQuery<[string, string, string, string, number | null, number, string, string, string]>(
  `INSERT INTO study_claims(id,scope_key,kind,body,revision,state,expires_at,updated_at,author_session,author_message)
   VALUES (?1,?2,?3,?4,1,?9,?5,?6,?7,?8)`, { name: 'study.create' });
const replace = defineQuery<[string, string, number, string, string, number | null, number, string, string]>(
  `UPDATE study_claims SET body=?4,state=?5,revision=revision+1,expires_at=?6,updated_at=?7,
   author_session=?8,author_message=?9 WHERE scope_key=?1 AND id=?2 AND revision=?3 AND state!='withdrawn'`,
  { name: 'study.replace' });
const clear = defineQuery<[string]>('DELETE FROM study_claim_edges WHERE claim_id=?1', { name: 'study.clear' });
const link = defineQuery<[string, number, string, string, string | null, string, string]>(
  `INSERT INTO study_claim_edges(claim_id,position,source_kind,entity_id,resource_id,revision,locator)
   VALUES (?1,?2,?3,?4,?5,?6,?7)`, { name: 'study.link' });
const affected = defineQuery<[string,string,string,number], {id:string}>(
  `SELECT DISTINCT c.id FROM study_claim_edges e JOIN study_claims c ON c.id=e.claim_id
   WHERE c.scope_key=?1 AND e.source_kind=?2 AND e.entity_id=?3 AND c.state!='withdrawn'
   ORDER BY c.id LIMIT 21 OFFSET ?4`, { name: 'study.affected' });

export const getClaim = (db: SqlExecutor, scope: string, id: string) => db.get(claim,[scope,id]);
export const getRefs = (db: SqlExecutor, id: string) => db.all(refs,[id]);
export const listClaims = (db: SqlExecutor, scope: string, kind: string | null, limit: number, offset: number) =>
  db.all(catalog,[scope,kind,limit,offset]);
export const consumers = (db: SqlExecutor, scope: string, ref: StudyRef, offset: number) =>
  db.all(affected,[scope,ref.source_kind,ref.entity_id,offset]);

// Version validation and edge replacement share one writer reservation. No
// network work, model calls or detached writes are allowed in the callback.
export function commitClaim(db: DatabaseHandle, next: StudyClaim, evidence: StudyRef[],
  session: string, message: string, validate: (tx: SqlExecutor) => void): void {
  db.transaction(tx => {
    validate(tx);
    const now = Date.now();
    if (next.revision === 1) {
      tx.run(create,[next.id,next.scope_key,next.kind,next.body,next.expires_at,now,session,message,next.state]);
    } else {
      if (tx.run(replace,[next.scope_key,next.id,next.revision - 1,next.body,next.state,
        next.expires_at,now,session,message]).changes !== 1) throw new Error('Stale revision. Reopen this claim.');
      tx.run(clear,[next.id]);
    }
    evidence.forEach((r,i) => tx.run(link,[next.id,i,r.source_kind,r.entity_id,r.resource_id,r.revision,r.locator]));
  }, { behavior: 'immediate' });
}

// SQLite data_version detects commits by other connections. total_changes()
// detects writes on this connection. Use the same handles before the read and
// again after acquiring BEGIN IMMEDIATE, never persist this transient stamp.
const stamp = defineQuery<void, { ver:number; n:number }>(
  'SELECT data_version AS ver,total_changes() AS n FROM pragma_data_version', {name:'study.stamp'});
export function changeStamp(db: SqlExecutor): string {
  const row = db.get(stamp);
  if (!row) throw new Error('Missing read epoch');
  return String(row.ver)+'/'+String(row.n);
}

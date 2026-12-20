/**
 * SQLite repository for `dstu.agent-mesh`.
 * Owns all schema DDL, SQL statements, and row-to-domain mapping for `agent-mesh.db`.
 */
import type { Row, SqlExecutor } from '../../../platform/storage/api.ts';
import type {
  BoardMessagePriority,
  BoardSenderKind,
  CliBinaryOverride,
  CustomCliTemplate,
  MeshCheckpointRecord,
  MeshThreadRecord,
  MeshThreadStatus,
  PeerExchangeKind,
  PeerExchangeRecord,
  PeerExchangeStatus,
  SwarmBoardMessage,
  SwarmMemberRecord,
  SwarmMemberStatus,
  SwarmSessionRecord,
  SwarmSessionStatus,
  WorkspaceBindingRecord,
} from '../src/contracts.ts';

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS mesh_workspace_bindings (
  chat_session_id TEXT PRIMARY KEY,
  root_path TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mesh_threads (
  thread_id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  roster_name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  external_session_id TEXT,
  status TEXT NOT NULL,
  human_controlled INTEGER NOT NULL DEFAULT 0,
  last_checkpoint_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_mesh_threads_session ON mesh_threads(chat_session_id, created_at);

CREATE TABLE IF NOT EXISTS mesh_peer_exchanges (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  question_or_summary TEXT NOT NULL,
  response_text TEXT,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mesh_peer_exchanges_session ON mesh_peer_exchanges(chat_session_id, created_at);

CREATE TABLE IF NOT EXISTS mesh_swarm_sessions (
  chat_session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  coordinator_agent TEXT NOT NULL,
  autonomous_hops INTEGER NOT NULL DEFAULT 0,
  max_autonomous_hops INTEGER NOT NULL DEFAULT 12,
  head_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mesh_swarm_members (
  chat_session_id TEXT NOT NULL,
  roster_name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role_title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  thread_id TEXT,
  external_session_id TEXT,
  last_seen_seq INTEGER NOT NULL DEFAULT 0,
  owned_globs_json TEXT NOT NULL DEFAULT '[]',
  human_controlled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_session_id, roster_name)
);

CREATE TABLE IF NOT EXISTS mesh_swarm_board (
  chat_session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sender TEXT NOT NULL,
  sender_kind TEXT NOT NULL,
  priority TEXT NOT NULL,
  text TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  channel TEXT NOT NULL DEFAULT 'general',
  reply_to_seq INTEGER,
  diff_ref TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (chat_session_id, seq)
);

CREATE TABLE IF NOT EXISTS mesh_custom_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '[]',
  resume_args_json TEXT NOT NULL DEFAULT '[]',
  env_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mesh_cli_overrides (
  agent_id TEXT PRIMARY KEY,
  executable_path TEXT,
  extra_args_json TEXT NOT NULL DEFAULT '[]',
  env_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mesh_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  roster_name TEXT,
  root_path TEXT NOT NULL,
  turn_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  is_git INTEGER NOT NULL DEFAULT 0,
  post_turn_hashes_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mesh_checkpoints_session ON mesh_checkpoints(chat_session_id, turn_seq);
`;

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonStringRecord(raw: unknown): Record<string, string> {
  const obj = parseJsonObject(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function rowToWorkspaceBinding(row: Row): WorkspaceBindingRecord {
  return {
    chatSessionId: String(row.chat_session_id),
    rootPath: String(row.root_path),
    updatedAt: String(row.updated_at),
  };
}

function rowToThread(row: Row): MeshThreadRecord {
  return {
    threadId: String(row.thread_id),
    chatSessionId: String(row.chat_session_id),
    agentId: String(row.agent_id),
    rosterName: String(row.roster_name),
    rootPath: String(row.root_path),
    externalSessionId: row.external_session_id === null ? null : String(row.external_session_id),
    status: String(row.status) as MeshThreadStatus,
    humanControlled: Number(row.human_controlled) !== 0,
    lastCheckpointId: row.last_checkpoint_id === null ? null : String(row.last_checkpoint_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    meta: parseJsonObject(row.meta_json),
  };
}

function rowToPeerExchange(row: Row): PeerExchangeRecord {
  return {
    id: String(row.id),
    chatSessionId: String(row.chat_session_id),
    fromAgent: String(row.from_agent),
    toAgent: String(row.to_agent),
    kind: String(row.kind) as PeerExchangeKind,
    questionOrSummary: String(row.question_or_summary),
    responseText: row.response_text === null ? null : String(row.response_text),
    changedFiles: parseJsonStringArray(row.changed_files_json),
    status: String(row.status) as PeerExchangeStatus,
    createdAt: String(row.created_at),
    completedAt: row.completed_at === null ? null : String(row.completed_at),
  };
}

function rowToSwarmSession(row: Row): SwarmSessionRecord {
  return {
    chatSessionId: String(row.chat_session_id),
    title: String(row.title),
    goal: String(row.goal),
    status: String(row.status) as SwarmSessionStatus,
    coordinatorAgent: String(row.coordinator_agent),
    autonomousHops: Number(row.autonomous_hops),
    maxAutonomousHops: Number(row.max_autonomous_hops),
    headSeq: Number(row.head_seq),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToSwarmMember(row: Row): SwarmMemberRecord {
  return {
    chatSessionId: String(row.chat_session_id),
    rosterName: String(row.roster_name),
    agentId: String(row.agent_id),
    roleTitle: String(row.role_title ?? ''),
    status: String(row.status) as SwarmMemberStatus,
    threadId: row.thread_id === null ? null : String(row.thread_id),
    externalSessionId: row.external_session_id === null ? null : String(row.external_session_id),
    lastSeenSeq: Number(row.last_seen_seq),
    ownedGlobs: parseJsonStringArray(row.owned_globs_json),
    humanControlled: Number(row.human_controlled) !== 0,
  };
}

function rowToBoardMessage(row: Row): SwarmBoardMessage {
  return {
    chatSessionId: String(row.chat_session_id),
    seq: Number(row.seq),
    sender: String(row.sender),
    senderKind: String(row.sender_kind) as BoardSenderKind,
    priority: String(row.priority) as BoardMessagePriority,
    text: String(row.text),
    mentions: parseJsonStringArray(row.mentions_json),
    channel: String(row.channel ?? 'general'),
    replyToSeq: row.reply_to_seq === null ? null : Number(row.reply_to_seq),
    diffRef: row.diff_ref === null ? null : String(row.diff_ref),
    createdAt: String(row.created_at),
  };
}

function rowToCustomTemplate(row: Row): CustomCliTemplate {
  return {
    id: String(row.id),
    name: String(row.name),
    command: String(row.command),
    args: parseJsonStringArray(row.args_json),
    resumeArgs: parseJsonStringArray(row.resume_args_json),
    env: parseJsonStringRecord(row.env_json),
    updatedAt: String(row.updated_at),
  };
}

function rowToCliOverride(row: Row): CliBinaryOverride {
  const rawPath = row.executable_path === null || row.executable_path === undefined ? null : String(row.executable_path).trim();
  return {
    agentId: String(row.agent_id),
    executablePath: rawPath || null,
    extraArgs: parseJsonStringArray(row.extra_args_json),
    env: parseJsonStringRecord(row.env_json),
    updatedAt: String(row.updated_at),
  };
}

function rowToCheckpoint(row: Row): MeshCheckpointRecord {
  return {
    checkpointId: String(row.checkpoint_id),
    chatSessionId: String(row.chat_session_id),
    threadId: String(row.thread_id),
    agentId: String(row.agent_id),
    rosterName: row.roster_name === null ? null : String(row.roster_name),
    rootPath: String(row.root_path),
    turnSeq: Number(row.turn_seq),
    kind: String(row.kind) as 'before' | 'after',
    ref: String(row.ref),
    isGit: Number(row.is_git) !== 0,
    postTurnHashes: parseJsonStringRecord(row.post_turn_hashes_json),
    createdAt: String(row.created_at),
  };
}

export class MeshStorageRepository {
  private readonly db: SqlExecutor;

  constructor(db: SqlExecutor) {
    this.db = db;
  }

  ensureSchema(): void {
    this.db.exec(SCHEMA_DDL);
  }

  // ---- Workspace Bindings ---------------------------------------------------

  getWorkspaceBinding(chatSessionId: string): WorkspaceBindingRecord | null {
    const row = this.db.get('SELECT * FROM mesh_workspace_bindings WHERE chat_session_id = ?', [chatSessionId]);
    return row ? rowToWorkspaceBinding(row) : null;
  }

  deleteWorkspaceBinding(chatSessionId: string): void {
    this.db.run('DELETE FROM mesh_workspace_bindings WHERE chat_session_id = ?', [chatSessionId]);
  }

  upsertWorkspaceBinding(chatSessionId: string, rootPath: string, updatedAt: string): void {
    this.db.run(
      `INSERT INTO mesh_workspace_bindings (chat_session_id, root_path, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(chat_session_id) DO UPDATE SET root_path = excluded.root_path, updated_at = excluded.updated_at`,
      [chatSessionId, rootPath, updatedAt],
    );
  }

  // ---- Threads --------------------------------------------------------------

  upsertThreadRow(params: {
    threadId: string;
    chatSessionId: string;
    agentId: string;
    rosterName: string;
    rootPath: string;
    externalSessionId: string | null;
    status: MeshThreadStatus;
    humanControlled: boolean;
    lastCheckpointId: string | null;
    createdAt: string;
    updatedAt: string;
    metaJson: string;
  }): void {
    this.db.run(
      `INSERT INTO mesh_threads (
        thread_id, chat_session_id, agent_id, roster_name, root_path,
        external_session_id, status, human_controlled, last_checkpoint_id,
        created_at, updated_at, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        agent_id = excluded.agent_id,
        roster_name = excluded.roster_name,
        root_path = excluded.root_path,
        external_session_id = excluded.external_session_id,
        status = excluded.status,
        human_controlled = excluded.human_controlled,
        last_checkpoint_id = excluded.last_checkpoint_id,
        updated_at = excluded.updated_at,
        meta_json = excluded.meta_json`,
      [
        params.threadId,
        params.chatSessionId,
        params.agentId,
        params.rosterName,
        params.rootPath,
        params.externalSessionId,
        params.status,
        params.humanControlled ? 1 : 0,
        params.lastCheckpointId,
        params.createdAt,
        params.updatedAt,
        params.metaJson,
      ],
    );
  }

  getThread(threadId: string): MeshThreadRecord | null {
    const row = this.db.get('SELECT * FROM mesh_threads WHERE thread_id = ?', [threadId]);
    return row ? rowToThread(row) : null;
  }

  listThreadsBySession(chatSessionId: string): MeshThreadRecord[] {
    const rows = this.db.all(
      'SELECT * FROM mesh_threads WHERE chat_session_id = ? ORDER BY created_at ASC, thread_id ASC',
      [chatSessionId],
    );
    return rows.map(rowToThread);
  }

  // A late completion on an older thread must not select it again after a reset or rebind.
  findLatestThreadForRoster(chatSessionId: string, rosterName: string): MeshThreadRecord | null {
    const row = this.db.get(
      `SELECT * FROM mesh_threads
       WHERE chat_session_id = ? AND roster_name = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      [chatSessionId, rosterName],
    );
    return row ? rowToThread(row) : null;
  }

  findLatestThreadForAgent(chatSessionId: string, agentOrRoster: string): MeshThreadRecord | null {
    const row = this.db.get(
      `SELECT * FROM mesh_threads
       WHERE chat_session_id = ? AND (roster_name = ? OR agent_id = ?)
       ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
      [chatSessionId, agentOrRoster, agentOrRoster],
    );
    return row ? rowToThread(row) : null;
  }

  reconcileOrphanedActiveRows(now: string): { threadsReconciled: number; membersReconciled: number } {
    const threadRes = this.db.run(
      `UPDATE mesh_threads
       SET status = 'stopped', updated_at = ?
       WHERE status IN ('running', 'working', 'waiting_children', 'waiting_approval')`,
      [now],
    );
    const memberRes = this.db.run(
      `UPDATE mesh_swarm_members
       SET status = 'stopped'
       WHERE status IN ('working', 'waiting_children', 'waiting_approval')`,
    );
    return {
      threadsReconciled: threadRes.changes,
      membersReconciled: memberRes.changes,
    };
  }

  // ---- Peer Exchanges -------------------------------------------------------

  insertPeerExchangeRow(params: {
    id: string;
    chatSessionId: string;
    fromAgent: string;
    toAgent: string;
    kind: PeerExchangeKind;
    questionOrSummary: string;
    changedFilesJson: string;
    status: PeerExchangeStatus;
    createdAt: string;
    completedAt: string | null;
  }): void {
    this.db.run(
      `INSERT INTO mesh_peer_exchanges (
        id, chat_session_id, from_agent, to_agent, kind,
        question_or_summary, response_text, changed_files_json, status, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.id,
        params.chatSessionId,
        params.fromAgent,
        params.toAgent,
        params.kind,
        params.questionOrSummary,
        null,
        params.changedFilesJson,
        params.status,
        params.createdAt,
        params.completedAt,
      ],
    );
  }

  updatePeerExchangeCompletion(params: {
    id: string;
    responseText: string | null;
    changedFilesJson: string;
    status: 'completed' | 'failed';
    completedAt: string;
  }): void {
    this.db.run(
      `UPDATE mesh_peer_exchanges
       SET response_text = ?, changed_files_json = ?, status = ?, completed_at = ?
       WHERE id = ?`,
      [params.responseText, params.changedFilesJson, params.status, params.completedAt, params.id],
    );
  }

  getPeerExchange(id: string): PeerExchangeRecord | null {
    const row = this.db.get('SELECT * FROM mesh_peer_exchanges WHERE id = ?', [id]);
    return row ? rowToPeerExchange(row) : null;
  }

  listPeerExchangesBySession(chatSessionId: string): PeerExchangeRecord[] {
    const rows = this.db.all(
      'SELECT * FROM mesh_peer_exchanges WHERE chat_session_id = ? ORDER BY created_at ASC, id ASC',
      [chatSessionId],
    );
    return rows.map(rowToPeerExchange);
  }

  // ---- Swarm Sessions, Members & Board --------------------------------------

  getSwarmSession(chatSessionId: string): SwarmSessionRecord | null {
    const row = this.db.get('SELECT * FROM mesh_swarm_sessions WHERE chat_session_id = ?', [chatSessionId]);
    return row ? rowToSwarmSession(row) : null;
  }

  upsertSwarmSessionRow(params: {
    chatSessionId: string;
    title: string;
    goal: string;
    status: SwarmSessionStatus;
    coordinatorAgent: string;
    autonomousHops: number;
    maxAutonomousHops: number;
    headSeq: number;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db.run(
      `INSERT INTO mesh_swarm_sessions (
        chat_session_id, title, goal, status, coordinator_agent,
        autonomous_hops, max_autonomous_hops, head_seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_session_id) DO UPDATE SET
        title = excluded.title,
        goal = excluded.goal,
        status = excluded.status,
        coordinator_agent = excluded.coordinator_agent,
        autonomous_hops = excluded.autonomous_hops,
        max_autonomous_hops = excluded.max_autonomous_hops,
        updated_at = excluded.updated_at`,
      [
        params.chatSessionId,
        params.title,
        params.goal,
        params.status,
        params.coordinatorAgent,
        params.autonomousHops,
        params.maxAutonomousHops,
        params.headSeq,
        params.createdAt,
        params.updatedAt,
      ],
    );
  }

  upsertSwarmMemberRow(params: {
    chatSessionId: string;
    rosterName: string;
    agentId: string;
    roleTitle: string;
    status: SwarmMemberStatus;
    threadId: string | null;
    externalSessionId: string | null;
    lastSeenSeq: number;
    ownedGlobsJson: string;
    humanControlled: boolean;
  }): void {
    this.db.run(
      `INSERT INTO mesh_swarm_members (
        chat_session_id, roster_name, agent_id, role_title, status,
        thread_id, external_session_id, last_seen_seq, owned_globs_json, human_controlled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_session_id, roster_name) DO UPDATE SET
        agent_id = excluded.agent_id,
        role_title = excluded.role_title,
        status = excluded.status,
        thread_id = excluded.thread_id,
        external_session_id = excluded.external_session_id,
        last_seen_seq = excluded.last_seen_seq,
        owned_globs_json = excluded.owned_globs_json,
        human_controlled = excluded.human_controlled`,
      [
        params.chatSessionId,
        params.rosterName,
        params.agentId,
        params.roleTitle,
        params.status,
        params.threadId,
        params.externalSessionId,
        params.lastSeenSeq,
        params.ownedGlobsJson,
        params.humanControlled ? 1 : 0,
      ],
    );
  }

  getSwarmMember(chatSessionId: string, rosterName: string): SwarmMemberRecord | null {
    const row = this.db.get(
      'SELECT * FROM mesh_swarm_members WHERE chat_session_id = ? AND roster_name = ?',
      [chatSessionId, rosterName],
    );
    return row ? rowToSwarmMember(row) : null;
  }

  listSwarmMembers(chatSessionId: string): SwarmMemberRecord[] {
    const rows = this.db.all(
      'SELECT * FROM mesh_swarm_members WHERE chat_session_id = ? ORDER BY rowid ASC',
      [chatSessionId],
    );
    return rows.map(rowToSwarmMember);
  }

  advanceSwarmHeadAndInsertBoardMessage(params: {
    chatSessionId: string;
    nextSeq: number;
    nextAutonomousHops: number;
    now: string;
    sender: string;
    senderKind: BoardSenderKind;
    priority: BoardMessagePriority;
    text: string;
    mentionsJson: string;
    channel: string;
    replyToSeq: number | null;
    diffRef: string | null;
  }): SwarmBoardMessage {
    this.db.run(
      `UPDATE mesh_swarm_sessions
       SET head_seq = ?, autonomous_hops = ?, updated_at = ?
       WHERE chat_session_id = ?`,
      [params.nextSeq, params.nextAutonomousHops, params.now, params.chatSessionId],
    );
    this.db.run(
      `INSERT INTO mesh_swarm_board (
        chat_session_id, seq, sender, sender_kind, priority, text,
        mentions_json, channel, reply_to_seq, diff_ref, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.chatSessionId,
        params.nextSeq,
        params.sender,
        params.senderKind,
        params.priority,
        params.text,
        params.mentionsJson,
        params.channel,
        params.replyToSeq,
        params.diffRef,
        params.now,
      ],
    );
    const row = this.db.one(
      'SELECT * FROM mesh_swarm_board WHERE chat_session_id = ? AND seq = ?',
      [params.chatSessionId, params.nextSeq],
    );
    return rowToBoardMessage(row);
  }

  readBoardMessagesSince(chatSessionId: string, sinceSeq: number, limit: number): SwarmBoardMessage[] {
    const rows = this.db.all(
      `SELECT * FROM mesh_swarm_board
       WHERE chat_session_id = ? AND seq > ?
       ORDER BY seq ASC LIMIT ?`,
      [chatSessionId, sinceSeq, limit],
    );
    return rows.map(rowToBoardMessage);
  }

  readRecentBoardMessages(chatSessionId: string, limit: number): SwarmBoardMessage[] {
    const rows = this.db.all(
      `SELECT * FROM (
         SELECT * FROM mesh_swarm_board
         WHERE chat_session_id = ?
         ORDER BY seq DESC LIMIT ?
       ) ORDER BY seq ASC`,
      [chatSessionId, limit],
    );
    return rows.map(rowToBoardMessage);
  }

  // ---- Checkpoints ----------------------------------------------------------

  upsertCheckpointRow(record: MeshCheckpointRecord): void {
    this.db.run(
      `INSERT INTO mesh_checkpoints (
        checkpoint_id, chat_session_id, thread_id, agent_id, roster_name,
        root_path, turn_seq, kind, ref, is_git, post_turn_hashes_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(checkpoint_id) DO UPDATE SET
        ref = excluded.ref,
        post_turn_hashes_json = excluded.post_turn_hashes_json`,
      [
        record.checkpointId,
        record.chatSessionId,
        record.threadId,
        record.agentId,
        record.rosterName ?? null,
        record.rootPath,
        record.turnSeq,
        record.kind,
        record.ref,
        record.isGit ? 1 : 0,
        JSON.stringify(record.postTurnHashes ?? {}),
        record.createdAt,
      ],
    );
  }

  getCheckpoint(checkpointId: string): MeshCheckpointRecord | null {
    const row = this.db.get('SELECT * FROM mesh_checkpoints WHERE checkpoint_id = ?', [checkpointId]);
    return row ? rowToCheckpoint(row) : null;
  }

  listCheckpointsBySession(chatSessionId: string): MeshCheckpointRecord[] {
    const rows = this.db.all(
      'SELECT * FROM mesh_checkpoints WHERE chat_session_id = ? ORDER BY turn_seq ASC, created_at ASC',
      [chatSessionId],
    );
    return rows.map(rowToCheckpoint);
  }

  // ---- Custom CLI Templates -------------------------------------------------

  listCustomTemplates(): CustomCliTemplate[] {
    const rows = this.db.all('SELECT * FROM mesh_custom_templates ORDER BY updated_at DESC, name ASC');
    return rows.map(rowToCustomTemplate);
  }

  getCustomTemplate(id: string): CustomCliTemplate | null {
    const row = this.db.get('SELECT * FROM mesh_custom_templates WHERE id = ?', [id]);
    return row ? rowToCustomTemplate(row) : null;
  }

  upsertCustomTemplateRow(params: {
    id: string;
    name: string;
    command: string;
    argsJson: string;
    resumeArgsJson: string;
    envJson: string;
    updatedAt: string;
  }): void {
    this.db.run(
      `INSERT INTO mesh_custom_templates (
        id, name, command, args_json, resume_args_json, env_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        command = excluded.command,
        args_json = excluded.args_json,
        resume_args_json = excluded.resume_args_json,
        env_json = excluded.env_json,
        updated_at = excluded.updated_at`,
      [
        params.id,
        params.name,
        params.command,
        params.argsJson,
        params.resumeArgsJson,
        params.envJson,
        params.updatedAt,
      ],
    );
  }

  deleteCustomTemplate(id: string): boolean {
    const res = this.db.run('DELETE FROM mesh_custom_templates WHERE id = ?', [id]);
    return res.changes > 0;
  }

  // ---- Built-in CLI Binary & Args Overrides ---------------------------------

  listCliOverrides(): CliBinaryOverride[] {
    const rows = this.db.all('SELECT * FROM mesh_cli_overrides ORDER BY agent_id ASC');
    return rows.map(rowToCliOverride);
  }

  getCliOverride(cleanId: string): CliBinaryOverride | null {
    const row = this.db.get('SELECT * FROM mesh_cli_overrides WHERE agent_id = ?', [cleanId]);
    return row ? rowToCliOverride(row) : null;
  }

  upsertCliOverrideRow(params: {
    agentId: string;
    executablePath: string | null;
    extraArgsJson: string;
    envJson: string;
    updatedAt: string;
  }): void {
    this.db.run(
      `INSERT INTO mesh_cli_overrides (
        agent_id, executable_path, extra_args_json, env_json, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        executable_path = excluded.executable_path,
        extra_args_json = excluded.extra_args_json,
        env_json = excluded.env_json,
        updated_at = excluded.updated_at`,
      [
        params.agentId,
        params.executablePath,
        params.extraArgsJson,
        params.envJson,
        params.updatedAt,
      ],
    );
  }

  deleteCliOverride(cleanId: string): boolean {
    const res = this.db.run('DELETE FROM mesh_cli_overrides WHERE agent_id = ?', [cleanId]);
    return res.changes > 0;
  }
}

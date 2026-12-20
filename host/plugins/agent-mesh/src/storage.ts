/**
 * SQLite persistence facade for `dstu.agent-mesh` (WAL mode on disk, `:memory:` for unit tests).
 *
 * Uses `openStartupDatabase` from `host/platform/storage/node.ts` and delegates all SQL
 * statements and schema DDL to `../repository/mesh-storage-repository.ts`.
 */
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ConnectionProfile } from '../../../platform/storage/api.ts';
import { openStartupDatabase, type StartupDatabase } from '../../../platform/storage/node.ts';
import { MeshStorageRepository } from '../repository/mesh-storage-repository.ts';
import type {
  BoardMessagePriority,
  BoardSenderKind,
  CliBinaryOverride,
  CliBinaryOverrideInput,
  CustomCliTemplate,
  CustomCliTemplateInput,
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
} from './contracts.ts';

const AGENT_MESH_PROFILE: ConnectionProfile = Object.freeze({
  foreignKeys: true,
  journalMode: 'WAL',
  synchronous: 'NORMAL',
  busyTimeoutMs: 5_000,
});

// Two successive profile edits may share a wall-clock millisecond. Keep the existing
// update time distinct so a queued turn cannot resume through a replaced configuration.
function nextCliUpdatedAt(previous?: string): string {
  const last = previous ? Date.parse(previous) : NaN;
  const now = Date.now();
  return new Date(last >= now ? last + 1 : now).toISOString();
}

export interface AgentMeshStorageOptions {
  /** Directory containing `agent-mesh.db`, or omit when `inMemory: true` / `dbPath` is supplied. */
  appDataDir?: string;
  /** Explicit SQLite file path or `:memory:`. */
  dbPath?: string;
  /** Opens an isolated `:memory:` database for deterministic tests. */
  inMemory?: boolean;
}

export class AgentMeshStorage {
  readonly dbPath: string;
  private readonly db: StartupDatabase;
  private readonly repo: MeshStorageRepository;
  private closed = false;

  constructor(options: AgentMeshStorageOptions = {}) {
    if (options.inMemory === true || options.dbPath === ':memory:') {
      this.dbPath = ':memory:';
    } else if (options.dbPath) {
      this.dbPath = options.dbPath;
    } else if (options.appDataDir) {
      this.dbPath = join(options.appDataDir, 'agent-mesh.db');
    } else {
      this.dbPath = ':memory:';
    }
    this.db = openStartupDatabase(this.dbPath, {
      label: 'agent-mesh',
      profile: AGENT_MESH_PROFILE,
    });
    this.repo = new MeshStorageRepository(this.db);
    this.repo.ensureSchema();
  }

  runImmediateTransaction<T>(work: () => T): T {
    if (this.db.inTransaction) {
      return work();
    }
    this.db.begin('immediate');
    try {
      const value = work();
      this.db.commit();
      return value;
    } catch (error) {
      this.db.rollback();
      throw error;
    }
  }

  // ---- Workspace Bindings ---------------------------------------------------

  getWorkspaceBinding(chatSessionId: string): WorkspaceBindingRecord | null {
    return this.repo.getWorkspaceBinding(chatSessionId);
  }

  setWorkspaceBinding(chatSessionId: string, rootPath: string | null): WorkspaceBindingRecord | null {
    if (rootPath === null || rootPath.trim() === '') {
      this.repo.deleteWorkspaceBinding(chatSessionId);
      return null;
    }
    const cleanRoot = rootPath.trim();
    const updatedAt = new Date().toISOString();
    this.repo.upsertWorkspaceBinding(chatSessionId, cleanRoot, updatedAt);
    return { chatSessionId, rootPath: cleanRoot, updatedAt };
  }

  // ---- Threads --------------------------------------------------------------

  upsertThread(input: {
    threadId: string;
    chatSessionId: string;
    agentId: string;
    rosterName: string;
    rootPath: string;
    externalSessionId?: string | null;
    status: MeshThreadStatus;
    humanControlled?: boolean;
    lastCheckpointId?: string | null;
    createdAt?: string;
    updatedAt?: string;
    meta?: Record<string, unknown>;
  }): MeshThreadRecord {
    const existing = this.getThread(input.threadId);
    const now = new Date().toISOString();
    const createdAt = existing?.createdAt ?? input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const externalSessionId =
      input.externalSessionId !== undefined ? input.externalSessionId : (existing?.externalSessionId ?? null);
    const humanControlled =
      input.humanControlled !== undefined ? input.humanControlled : (existing?.humanControlled ?? false);
    const lastCheckpointId =
      input.lastCheckpointId !== undefined ? input.lastCheckpointId : (existing?.lastCheckpointId ?? null);
    const meta = input.meta !== undefined ? input.meta : (existing?.meta ?? {});

    this.repo.upsertThreadRow({
      threadId: input.threadId,
      chatSessionId: input.chatSessionId,
      agentId: input.agentId,
      rosterName: input.rosterName,
      rootPath: input.rootPath,
      externalSessionId,
      status: input.status,
      humanControlled,
      lastCheckpointId,
      createdAt,
      updatedAt,
      metaJson: JSON.stringify(meta),
    });
    return this.getThread(input.threadId)!;
  }

  getThread(threadId: string): MeshThreadRecord | null {
    return this.repo.getThread(threadId);
  }

  listThreadsBySession(chatSessionId: string): MeshThreadRecord[] {
    return this.repo.listThreadsBySession(chatSessionId);
  }

  findLatestThreadForRoster(chatSessionId: string, rosterName: string): MeshThreadRecord | null {
    return this.repo.findLatestThreadForRoster(chatSessionId, rosterName);
  }

  findLatestThreadForAgent(
    chatSessionId: string,
    agentOrRoster: string,
  ): MeshThreadRecord | null {
    return this.repo.findLatestThreadForAgent(chatSessionId, agentOrRoster);
  }

  updateThreadPatch(
    threadId: string,
    patch: {
      status?: MeshThreadStatus;
      externalSessionId?: string | null;
      humanControlled?: boolean;
      lastCheckpointId?: string | null;
      meta?: Record<string, unknown>;
    },
  ): MeshThreadRecord | null {
    const existing = this.getThread(threadId);
    if (!existing) return null;
    return this.upsertThread({
      threadId: existing.threadId,
      chatSessionId: existing.chatSessionId,
      agentId: existing.agentId,
      rosterName: existing.rosterName,
      rootPath: existing.rootPath,
      externalSessionId: patch.externalSessionId !== undefined ? patch.externalSessionId : existing.externalSessionId,
      status: patch.status ?? existing.status,
      humanControlled: patch.humanControlled !== undefined ? patch.humanControlled : existing.humanControlled,
      lastCheckpointId: patch.lastCheckpointId !== undefined ? patch.lastCheckpointId : existing.lastCheckpointId,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
      meta: patch.meta ?? existing.meta,
    });
  }

  /**
   * Startup crash reconciliation (Spec §IV.7): transitions any orphaned active threads and
   * swarm members back to `'stopped'` while preserving `external_session_id` for `--resume`.
   */
  reconcileOrphanedActiveRecords(): { threadsReconciled: number; membersReconciled: number } {
    return this.runImmediateTransaction(() => this.repo.reconcileOrphanedActiveRows(new Date().toISOString()));
  }

  // ---- Peer Exchanges -------------------------------------------------------

  createPeerExchange(input: {
    id?: string;
    chatSessionId: string;
    fromAgent: string;
    toAgent: string;
    kind: PeerExchangeKind;
    questionOrSummary: string;
    changedFiles?: string[];
    status?: PeerExchangeStatus;
  }): PeerExchangeRecord {
    const id = input.id ?? `peer_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const status = input.status ?? 'running';
    this.repo.insertPeerExchangeRow({
      id,
      chatSessionId: input.chatSessionId,
      fromAgent: input.fromAgent,
      toAgent: input.toAgent,
      kind: input.kind,
      questionOrSummary: input.questionOrSummary,
      changedFilesJson: JSON.stringify(input.changedFiles ?? []),
      status,
      createdAt,
      completedAt: status === 'completed' || status === 'failed' ? createdAt : null,
    });
    return this.getPeerExchange(id)!;
  }

  completePeerExchange(
    id: string,
    patch: {
      responseText?: string | null;
      changedFiles?: string[];
      status: 'completed' | 'failed';
    },
  ): PeerExchangeRecord | null {
    const existing = this.getPeerExchange(id);
    if (!existing) return null;
    const completedAt = new Date().toISOString();
    this.repo.updatePeerExchangeCompletion({
      id,
      responseText: patch.responseText !== undefined ? patch.responseText : existing.responseText,
      changedFilesJson: JSON.stringify(patch.changedFiles ?? existing.changedFiles),
      status: patch.status,
      completedAt,
    });
    return this.getPeerExchange(id);
  }

  getPeerExchange(id: string): PeerExchangeRecord | null {
    return this.repo.getPeerExchange(id);
  }

  listPeerExchangesBySession(chatSessionId: string): PeerExchangeRecord[] {
    return this.repo.listPeerExchangesBySession(chatSessionId);
  }

  // ---- Swarm Sessions, Members & Board --------------------------------------

  getSwarmSession(chatSessionId: string): SwarmSessionRecord | null {
    return this.repo.getSwarmSession(chatSessionId);
  }

  upsertSwarmSession(input: {
    chatSessionId: string;
    title: string;
    goal: string;
    status?: SwarmSessionStatus;
    coordinatorAgent?: string;
    autonomousHops?: number;
    maxAutonomousHops?: number;
  }): SwarmSessionRecord {
    const existing = this.getSwarmSession(input.chatSessionId);
    const now = new Date().toISOString();
    const createdAt = existing?.createdAt ?? now;
    const status = input.status ?? existing?.status ?? 'active';
    const coordinatorAgent = input.coordinatorAgent ?? existing?.coordinatorAgent ?? 'deepstudent';
    const autonomousHops = input.autonomousHops ?? existing?.autonomousHops ?? 0;
    const maxAutonomousHops = input.maxAutonomousHops ?? existing?.maxAutonomousHops ?? 12;
    const headSeq = existing?.headSeq ?? 0;

    this.repo.upsertSwarmSessionRow({
      chatSessionId: input.chatSessionId,
      title: input.title,
      goal: input.goal,
      status,
      coordinatorAgent,
      autonomousHops,
      maxAutonomousHops,
      headSeq,
      createdAt,
      updatedAt: now,
    });
    return this.getSwarmSession(input.chatSessionId)!;
  }

  updateSwarmSessionPatch(
    chatSessionId: string,
    patch: {
      title?: string;
      goal?: string;
      status?: SwarmSessionStatus;
      coordinatorAgent?: string;
      autonomousHops?: number;
      maxAutonomousHops?: number;
    },
  ): SwarmSessionRecord | null {
    const existing = this.getSwarmSession(chatSessionId);
    if (!existing) return null;
    return this.upsertSwarmSession({
      chatSessionId,
      title: patch.title ?? existing.title,
      goal: patch.goal ?? existing.goal,
      status: patch.status ?? existing.status,
      coordinatorAgent: patch.coordinatorAgent ?? existing.coordinatorAgent,
      autonomousHops: patch.autonomousHops !== undefined ? patch.autonomousHops : existing.autonomousHops,
      maxAutonomousHops: patch.maxAutonomousHops !== undefined ? patch.maxAutonomousHops : existing.maxAutonomousHops,
    });
  }

  upsertSwarmMember(input: {
    chatSessionId: string;
    rosterName: string;
    agentId: string;
    roleTitle?: string;
    status?: SwarmMemberStatus;
    threadId?: string | null;
    externalSessionId?: string | null;
    lastSeenSeq?: number;
    ownedGlobs?: string[];
    humanControlled?: boolean;
  }): SwarmMemberRecord {
    const existing = this.getSwarmMember(input.chatSessionId, input.rosterName);
    const roleTitle = input.roleTitle !== undefined ? input.roleTitle : (existing?.roleTitle ?? '');
    const status = input.status ?? existing?.status ?? 'parked';
    const threadId = input.threadId !== undefined ? input.threadId : (existing?.threadId ?? null);
    const externalSessionId =
      input.externalSessionId !== undefined ? input.externalSessionId : (existing?.externalSessionId ?? null);
    const lastSeenSeq = input.lastSeenSeq !== undefined ? input.lastSeenSeq : (existing?.lastSeenSeq ?? 0);
    const ownedGlobs = input.ownedGlobs !== undefined ? input.ownedGlobs : (existing?.ownedGlobs ?? []);
    const humanControlled =
      input.humanControlled !== undefined ? input.humanControlled : (existing?.humanControlled ?? false);

    this.repo.upsertSwarmMemberRow({
      chatSessionId: input.chatSessionId,
      rosterName: input.rosterName,
      agentId: input.agentId,
      roleTitle,
      status,
      threadId,
      externalSessionId,
      lastSeenSeq,
      ownedGlobsJson: JSON.stringify(ownedGlobs),
      humanControlled,
    });
    return this.getSwarmMember(input.chatSessionId, input.rosterName)!;
  }

  getSwarmMember(chatSessionId: string, rosterName: string): SwarmMemberRecord | null {
    return this.repo.getSwarmMember(chatSessionId, rosterName);
  }

  listSwarmMembers(chatSessionId: string): SwarmMemberRecord[] {
    return this.repo.listSwarmMembers(chatSessionId);
  }

  appendBoardMessage(input: {
    chatSessionId: string;
    sender: string;
    senderKind: BoardSenderKind;
    priority: BoardMessagePriority;
    text: string;
    mentions: string[];
    channel?: string;
    replyToSeq?: number | null;
    diffRef?: string | null;
  }): SwarmBoardMessage {
    return this.runImmediateTransaction(() => {
      let session = this.getSwarmSession(input.chatSessionId);
      if (!session) {
        session = this.upsertSwarmSession({
          chatSessionId: input.chatSessionId,
          title: 'Swarm Collaboration',
          goal: '',
          status: 'active',
        });
      }
      const nextSeq = session.headSeq + 1;
      const now = new Date().toISOString();
      const nextAutonomousHops = input.senderKind === 'human' ? 0 : session.autonomousHops;

      return this.repo.advanceSwarmHeadAndInsertBoardMessage({
        chatSessionId: input.chatSessionId,
        nextSeq,
        nextAutonomousHops,
        now,
        sender: input.sender,
        senderKind: input.senderKind,
        priority: input.priority,
        text: input.text,
        mentionsJson: JSON.stringify(input.mentions),
        channel: input.channel ?? 'general',
        replyToSeq: input.replyToSeq ?? null,
        diffRef: input.diffRef ?? null,
      });
    });
  }

  readBoardMessages(
    chatSessionId: string,
    options: { sinceSeq?: number; limit?: number } = {},
  ): SwarmBoardMessage[] {
    const sinceSeq = options.sinceSeq ?? 0;
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    if (options.sinceSeq !== undefined) {
      return this.repo.readBoardMessagesSince(chatSessionId, sinceSeq, limit);
    }
    return this.repo.readRecentBoardMessages(chatSessionId, limit);
  }

  // ---- Checkpoints ----------------------------------------------------------

  saveCheckpoint(record: MeshCheckpointRecord): MeshCheckpointRecord {
    this.repo.upsertCheckpointRow(record);
    return this.getCheckpoint(record.checkpointId)!;
  }

  getCheckpoint(checkpointId: string): MeshCheckpointRecord | null {
    return this.repo.getCheckpoint(checkpointId);
  }

  listCheckpointsBySession(chatSessionId: string): MeshCheckpointRecord[] {
    return this.repo.listCheckpointsBySession(chatSessionId);
  }

  // ---- Custom CLI Templates -------------------------------------------------

  listCustomTemplates(): CustomCliTemplate[] {
    return this.repo.listCustomTemplates();
  }

  getCustomTemplate(id: string): CustomCliTemplate | null {
    return this.repo.getCustomTemplate(id);
  }

  saveCustomTemplate(input: CustomCliTemplateInput): CustomCliTemplate {
    const cleanName = input.name.trim();
    const cleanCommand = input.command.trim();
    if (!cleanName || !cleanCommand) {
      throw new Error('AGENT_MESH_INVALID_TEMPLATE: name and command are required');
    }
    const id = input.id?.trim() || `tpl_${randomUUID()}`;
    const updatedAt = nextCliUpdatedAt(this.getCustomTemplate(id)?.updatedAt);
    this.repo.upsertCustomTemplateRow({
      id,
      name: cleanName,
      command: cleanCommand,
      argsJson: JSON.stringify(input.args ?? []),
      resumeArgsJson: JSON.stringify(input.resumeArgs ?? []),
      envJson: JSON.stringify(input.env ?? {}),
      updatedAt,
    });
    return this.getCustomTemplate(id)!;
  }

  deleteCustomTemplate(id: string): boolean {
    return this.repo.deleteCustomTemplate(id);
  }

  // ---- Built-in CLI Binary & Args Overrides ---------------------------------

  listCliOverrides(): CliBinaryOverride[] {
    return this.repo.listCliOverrides();
  }

  getCliOverride(agentId: string): CliBinaryOverride | null {
    const cleanId = agentId.trim().replace(/^@+/, '').toLowerCase();
    if (!cleanId) return null;
    return this.repo.getCliOverride(cleanId);
  }

  saveCliOverride(input: CliBinaryOverrideInput): CliBinaryOverride | null {
    const cleanId = input.agentId.trim().replace(/^@+/, '').toLowerCase();
    if (!cleanId) {
      throw new Error('AGENT_MESH_INVALID_CLI_OVERRIDE: agentId is required');
    }
    const cleanPath = typeof input.executablePath === 'string' ? input.executablePath.trim() : '';
    const cleanArgs = (input.extraArgs ?? []).map((a) => a.trim()).filter(Boolean);
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.env ?? {})) {
      const ck = k.trim();
      if (ck) cleanEnv[ck] = String(v);
    }

    if (!cleanPath && cleanArgs.length === 0 && Object.keys(cleanEnv).length === 0) {
      this.deleteCliOverride(cleanId);
      return null;
    }

    const updatedAt = nextCliUpdatedAt(this.getCliOverride(cleanId)?.updatedAt);
    this.repo.upsertCliOverrideRow({
      agentId: cleanId,
      executablePath: cleanPath || null,
      extraArgsJson: JSON.stringify(cleanArgs),
      envJson: JSON.stringify(cleanEnv),
      updatedAt,
    });
    return this.getCliOverride(cleanId);
  }

  deleteCliOverride(agentId: string): boolean {
    const cleanId = agentId.trim().replace(/^@+/, '').toLowerCase();
    if (!cleanId) return false;
    return this.repo.deleteCliOverride(cleanId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

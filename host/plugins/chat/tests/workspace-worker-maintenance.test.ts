import { copyFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { StorageServiceImpl } from '../../../platform/storage/service.ts';
import orchestration from '../../agent-orchestration/index.ts';
import workspace from '../../agent-workspace/index.ts';
import { newSubagentTask } from '../../agent-workspace/api.ts';
import { MAX_CONCURRENT_WORKERS } from '../../agent-workspace/portable.ts';
import backup from '../../backup/index.ts';
import chat from '../index.ts';
import { ChatV2Error, type ChatExecutionContext, type ToolExecutor } from '../api.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture, vfsStub } from './database-fixture.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function jobDone(host: TestHost, jobId: string) {
  return vi.waitFor(async () => {
    const job = await host.invoke<{ status: string; error: string | null; result: { output_path: string } }>(
      'data_governance_get_backup_job', { jobId });
    expect(['completed', 'failed', 'cancelled']).toContain(job.status);
    return job;
  }, { timeout: 10_000, interval: 10 });
}

async function fixture(tools?: ToolExecutor[]) {
  const db = databaseFixture();
  let storage = db.storage;
  let host: TestHost | undefined;
  onTestFinished(async () => {
    await host?.dispose();
    if (storage !== db.storage) storage.dispose();
    db.dispose();
  });
  for (const name of ['vfs', 'llm_usage', 'mistakes'] as const) {
    expect(db.coordinator.migrateSingle(name).success).toBe(true);
  }
  // Observe the real participant without replacing its wait or the storage barrier.
  const draining = deferred<void>();
  const register = storage.registerMaintenanceParticipant.bind(storage);
  storage.registerMaintenanceParticipant = (name, participant) => {
    const enter = participant.enterMaintenance.bind(participant);
    return register(name, { ...participant, enterMaintenance(...args) {
      const ready = enter(...args);
      if (participant.databases?.includes('chat_v2')) draining.resolve();
      return ready;
    } });
  };
  const pipeline = deferred<string>();
  const execute = vi.fn(() => pipeline.promise);
  const start = () => createTestHost({ app: { dataDir: db.root }, plugins: [workspace, chat, backup], provide: {
    storage, vfs: vfsStub, settings: {}, secrets: {}, startupGate: { waitStartupReady: async () => true },
    ...(tools && { agentTools: { registerToolExecutors: (entries: ToolExecutor[]) => {
      tools.push(...entries);
      return { dispose: () => undefined };
    }, toolExecutors: () => tools } }),
    chatPipeline: { execute, attachChildToTree: () => ({ effectiveBudget: {}, release: () => {} }) },
  } });
  host = await start();
  host.ctx.chatSession.createSession(newSession('owner', 'chat'));
  const { workspace_id: ws } = await host.invoke<{ workspace_id: string }>('workspace_create', { sessionId: 'owner', request: {} });
  host.ctx.agentWorkspace.registerAgent(ws, 'owner', 'coordinator', null, null);
  const reopen = async () => {
    await host!.dispose();
    storage.dispose();
    storage = new StorageServiceImpl({ baseDir: db.root, dataLocalDir: db.root });
    host = await start();
    return host;
  };
  const create = (initial_task: string) => host!.invoke<{ agent_session_id: string }>('workspace_create_agent',
    { request: { workspace_id: ws, requester_session_id: 'owner', initial_task } });
  return { host, storage, pipeline, execute, ws, reopen, create, draining: draining.promise };
}

it('preserves a detached worker failure across a real backup and restart', async () => {
  const { host, storage, pipeline, execute, ws, reopen, create, draining } = await fixture();
  const { agent_session_id: worker } = await create('offline');
  expect(execute).toHaveBeenCalledOnce();
  const task = host.ctx.agentWorkspace.getTaskManager(ws).getAgentTask(worker)!;
  expect(task.status).toBe('running');
  expect(host.ctx.chatState.hasActiveStream(worker)).toBe(true);
  const snapshot = deferred<void>();
  const resume = deferred<void>();
  const original = storage.openFile.bind(storage);
  storage.openFile = (path, options) => {
    const handle = original(path, options);
    if (options?.label?.startsWith('backup:')) {
      const copy = handle.backupTo.bind(handle);
      handle.backupTo = async destination => {
        snapshot.resolve();
        await resume.promise;
        return copy(destination);
      };
    }
    return handle;
  };
  const { job_id } = await host.invoke<{ job_id: string }>('data_governance_run_backup', { includeAssets: false });
  const finished = jobDone(host, job_id);
  try {
    await Promise.race([draining, snapshot.promise, finished]);
    pipeline.reject(new Error('offline'));
    await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0));
    await Promise.race([snapshot.promise, finished]);
    expect(await host.invoke('data_governance_get_maintenance_status')).toMatchObject({
      is_in_maintenance_mode: true, blocked_components: expect.arrayContaining(['chat_v2', 'workspaces']),
    });
    expect(host.ctx.agentWorkspace.isInMaintenanceMode()).toBe(true);
  } finally { resume.resolve(); }
  const job = await finished;
  expect(host.eventsNamed('workspace_agent_completion')).toEqual([
    expect.objectContaining({ task_id: task.id, agent_session_id: worker, status: 'failed', error: 'offline' }),
  ]);
  const { run_id } = host.eventsNamed('workspace_agent_completion')[0] as { run_id: string };
  expect(job.status, job.error ?? '').toBe('completed');
  const root = join(host.app.dataDir, 'recovery', 'backups', job.result.output_path);
  const archived = (file: string, sql: string, key: string) => {
    const handle = storage.openFile(join(root, file), { profile: { readonly: true }, mustExist: true });
    try { return handle.pluck(sql, [key]); } finally { storage.close(handle); }
  };
  expect.soft(archived('chat_v2.db', 'SELECT state FROM completion_outbox WHERE run_id = ?', run_id)).toBe('delivered');
  expect.soft(archived(`workspaces/ws_${ws}.db`, 'SELECT status FROM subagent_task WHERE id = ?', task.id)).toBe('failed');
  const next = await reopen();
  const restored = await next.invoke('workspace_restore_executions', { sessionId: 'owner', workspaceId: ws });
  const coordinator = next.ctx.agentWorkspace;
  const row = coordinator.getTaskManager(ws).getTask(task.id);
  const outbox = next.ctx.agentCompletionOutbox.getByRunId(run_id);
  const results = coordinator.listMessages(ws, 100).filter(m => m.messageType === 'result');
  expect.soft(row).toMatchObject({ status: 'failed', resultSummary: 'offline' });
  expect.soft(restored).toMatchObject({ subagent_tasks_restored: 0, unknown_tasks: [] });
  expect.soft(outbox?.state).toBe('delivered');
  expect.soft(results).toHaveLength(1);
  expect(execute).toHaveBeenCalledOnce();
});

it('does not switch workspace files while an admitted worker is still settling', async () => {
  const { host, storage, pipeline, ws, create } = await fixture();
  const coordinator = host.ctx.agentWorkspace;
  const path = join(storage.locations.activeDir, 'workspaces', `ws_${ws}.db`);
  await coordinator.enterMaintenanceMode();
  copyFileSync(path, path + '.previous');
  coordinator.exitMaintenanceMode();
  const { agent_session_id: worker } = await create('offline');
  const task = coordinator.getTaskManager(ws).getAgentTask(worker)!;
  expect(task.status).toBe('running');
  await expect(coordinator.enterMaintenanceMode()).rejects.toThrow(/still running/);
  expect(coordinator.isInMaintenanceMode()).toBe(false);
  pipeline.reject(new Error('offline'));
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0));
  const saved = { status: 'failed', resultSummary: 'offline' };
  expect(coordinator.getTaskManager(ws).getTask(task.id)).toMatchObject(saved);
  await coordinator.enterMaintenanceMode();
  renameSync(path, path + '.settled');
  renameSync(path + '.previous', path);
  coordinator.exitMaintenanceMode();
  expect(coordinator.getTaskManager(ws).getTask(task.id)).toBeNull();
  expect(coordinator.listMessages(ws, 100)).toEqual([]);
  await coordinator.enterMaintenanceMode();
  renameSync(path + '.settled', path);
  coordinator.exitMaintenanceMode();
  expect(coordinator.getTaskManager(ws).getTask(task.id)).toMatchObject(saved);
  expect(coordinator.listMessages(ws, 100).filter(m => m.messageType === 'result')).toHaveLength(1);
});

it('rolls back a timed-out drain and keeps cancelled work pinned until both workers settle', async () => {
  const { host, storage, pipeline, execute, ws, reopen, create } = await fixture();
  const second = deferred<string>();
  execute.mockImplementationOnce(() => pipeline.promise).mockImplementationOnce(() => second.promise);
  const first = await create('first');
  const unrelated = await storage.enterMaintenance(['vfs']);
  unrelated.release();
  await expect(storage.enterMaintenance(['chat_v2'], { drainTimeoutMs: 1 })).rejects.toThrow(/draining workspace workers/);
  const cancelled = await create('second');
  expect(host.ctx.chatState.cancelStream(cancelled.agent_session_id)).toBe(true);
  expect(host.ctx.chatState.hasActiveStream(cancelled.agent_session_id)).toBe(false);
  const closing = storage.enterMaintenance(['chat_v2']);
  pipeline.resolve('done');
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(1));
  await expect(host.ctx.agentWorkspace.enterMaintenanceMode()).rejects.toThrow(/still running/);
  await expect(create('late')).rejects.toContain('maintenance');
  expect(host.ctx.agentWorkspace.listAgents(ws)).toHaveLength(3);
  second.reject(new ChatV2Error('Cancelled'));
  const lease = await closing;
  try {
    expect(() => storage.database('chat_v2')).toThrow(/maintenance/);
    expect(host.eventsNamed('workspace_agent_completion')).toHaveLength(2);
  } finally { lease.release(); }
  const next = await reopen();
  const restored = await next.invoke('workspace_restore_executions', { sessionId: 'owner', workspaceId: ws });
  expect(restored).toMatchObject({ unknown_tasks: [], subagent_tasks_restored: 0 });
  const tasks = next.ctx.agentWorkspace.getTaskManager(ws).listRecentTasks(10);
  expect(tasks).toHaveLength(2);
  expect(tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ agentSessionId: first.agent_session_id, status: 'completed' }),
    expect.objectContaining({ agentSessionId: cancelled.agent_session_id, status: 'cancelled' }),
  ]));
  expect(execute).toHaveBeenCalledTimes(2);
});

function subagentTool(host: TestHost, ws: string, tools: ToolExecutor[]) {
  const executor = tools.find(tool => tool.canHandle('builtin-subagent_call'))!;
  expect(executor).toBeDefined();
  const model = deferred<{ id: string; enabled: boolean }[]>();
  const getApiConfigs = vi.fn(() => model.promise);
  const call = (args: Record<string, string>, signal = new AbortController().signal) => executor.execute({
    id: 'call', name: 'builtin-subagent_call', arguments: { task: 'test', workspace_id: ws, wait: false, ...args },
  }, {
    jobs: host.ctx.chatState.jobs.forSession('owner'),
    session_id: 'owner', message_id: 'message', block_id: 'block', chat_v2_db: {}, skill_contents: null, llm_manager: { getApiConfigs },
    cancellation_token: signal, isCancelled: () => signal.aborted, services: host.ctx,
    windowRef: () => ({ window: 'main', webview: 'main' }), emitToolCallStart() {}, emitToolCallEnd() {},
    emitToolCallError() {}, saveToolBlock() {},
  } as unknown as ChatExecutionContext);
  return { call, model, getApiConfigs };
}

it('keeps tool dispatch from creating pending tasks while a backup is draining workers', async () => {
  const tools: ToolExecutor[] = [];
  const { host, storage, ws, pipeline, execute, draining } = await fixture(tools);
  await host.install(orchestration);
  const { call, model, getApiConfigs } = subagentTool(host, ws, tools);
  const first = await call({});
  expect(first).toMatchObject({ success: true, output: { status: 'running' } });
  const { agent_session_id } = first.output as { agent_session_id: string };
  const pendingModel = call({ model: 'local' });
  expect(getApiConfigs).toHaveBeenCalledOnce();
  const closing = storage.enterMaintenance(['chat_v2']);
  try {
    await Promise.race([draining, closing]);
    model.resolve([{ id: 'local', enabled: true }]);
    expect.soft(await pendingModel).toMatchObject({ success: false, error: expect.stringMatching(/maintenance/) });
    expect.soft(await call({})).toMatchObject({ success: false, error: expect.stringMatching(/maintenance/) });
    expect.soft(await call({ resume_agent_session_id: agent_session_id })).toMatchObject({
      success: false, error: expect.stringMatching(/maintenance/),
    });
    expect.soft(host.ctx.agentWorkspace.listAgents(ws)).toHaveLength(2);
    expect.soft(host.ctx.agentWorkspace.getTaskManager(ws).listRecentTasks(10)).toHaveLength(1);
    expect.soft(host.ctx.agentWorkspace.listMessages(ws, 100)).toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    pipeline.reject(new Error('offline'));
    (await closing).release();
  }
});

it('removes a cancelled dispatch from the worker queue before a permit becomes available', async () => {
  const tools: ToolExecutor[] = [];
  const { host, ws, pipeline, execute, create } = await fixture(tools);
  await host.install(orchestration);
  const { call } = subagentTool(host, ws, tools);
  const coordinator = host.ctx.agentWorkspace;
  try {
    for (let i = 0; i < MAX_CONCURRENT_WORKERS; i++) await create(String(i));
    const controller = new AbortController();
    const queued = call({}, controller.signal);
    await vi.waitFor(() => expect(coordinator.listAgents(ws).some(agent => agent.status === 'queued')).toBe(true));
    const worker = coordinator.listAgents(ws).find(agent => agent.status === 'queued')!;
    const tasks = coordinator.getTaskManager(ws);
    const task = tasks.getAgentTask(worker.sessionId)!;
    expect(task.status).toBe('pending');
    controller.abort();
    expect(await queued).toMatchObject({ success: false, error: 'Subagent call cancelled' });
    expect(coordinator.getAgent(ws, worker.sessionId)?.status).toBe('cancelled');
    expect(tasks.getTask(task.id)?.status).toBe('cancelled');
    expect(execute).toHaveBeenCalledTimes(MAX_CONCURRENT_WORKERS);
  } finally { pipeline.resolve('done'); }
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0));
  expect(execute).toHaveBeenCalledTimes(MAX_CONCURRENT_WORKERS);
});

it('allows already queued work to finish without admitting a later worker', async () => {
  const { host, storage, ws, pipeline, execute, draining, create } = await fixture();
  for (let i = 0; i < MAX_CONCURRENT_WORKERS; i++) await create(String(i));
  const queued = create('queued');
  const coordinator = host.ctx.agentWorkspace;
  await vi.waitFor(() => expect(coordinator.listAgents(ws).some(a => a.status === 'queued')).toBe(true));
  const closing = storage.enterMaintenance(['chat_v2']);
  try {
    await Promise.race([draining, closing]);
    await expect(create('late')).rejects.toContain('maintenance');
    expect(execute).toHaveBeenCalledTimes(MAX_CONCURRENT_WORKERS);
  } finally {
    pipeline.resolve('done');
    await queued;
    (await closing).release();
  }
  expect(execute).toHaveBeenCalledTimes(MAX_CONCURRENT_WORKERS + 1);
  const tasks = coordinator.getTaskManager(ws).listRecentTasks(100);
  expect(tasks).toHaveLength(MAX_CONCURRENT_WORKERS + 1);
  expect(tasks.every(t => t.status === 'completed')).toBe(true);
});

it('leaves no subagent session when workspace-only maintenance starts during model validation', async () => {
  const tools: ToolExecutor[] = [];
  const { host, ws, execute, create, reopen } = await fixture(tools);
  await host.install(orchestration);
  const { call, model, getApiConfigs } = subagentTool(host, ws, tools);
  const coordinator = host.ctx.agentWorkspace;
  const sessions = (app: TestHost) => app.ctx.chatSession.database.getConn()
    .all('SELECT id, persist_status FROM chat_v2_sessions ORDER BY id');
  const changes = (app: TestHost) => app.ctx.chatSession.database.getConn()
    .all("SELECT record_id, operation FROM __change_log WHERE table_name = 'chat_v2_sessions' ORDER BY id");
  const beforeChanges = changes(host);
  const before = sessions(host);
  const pending = call({ model: 'local' });
  expect(getApiConfigs).toHaveBeenCalledOnce();
  await coordinator.enterMaintenanceMode();
  try {
    model.resolve([{ id: 'local', enabled: true }]);
    expect.soft(await pending).toMatchObject({ success: false, error: expect.stringMatching(/maintenance/i) });
    await expect(create('late')).rejects.toContain('maintenance');
    expect.soft(sessions(host)).toEqual(before);
    expect.soft(changes(host)).toEqual(beforeChanges);
    expect(execute).not.toHaveBeenCalled();
  } finally { coordinator.exitMaintenanceMode(); }
  const next = await reopen();
  expect.soft(sessions(next)).toEqual(before);
  expect.soft(changes(next)).toEqual(beforeChanges);
  expect(next.ctx.agentWorkspace.listAgents(ws)).toHaveLength(1);
  expect(next.ctx.agentWorkspace.listMessages(ws, 100)).toEqual([]);
  expect(next.ctx.agentWorkspace.getTaskManager(ws).listRecentTasks(10)).toEqual([]);
  expect(next.ctx.chatSession.database.getConn().pluck('SELECT COUNT(*) FROM completion_outbox')).toBe(0);
});

it('does not persist a workspace tool session before dispatch is refused during drain', async () => {
  const { host, ws, storage, pipeline, create, draining, execute } = await fixture();
  await create('first');
  const runtime = host.ctx.chatWorkerRuntime;
  const tool = host.ctx.agentWorkspaceTools.createWorkspace({
    sessionId: 'owner', chatV2Db: runtime.sessionStore,
    runWorkspaceAgentBackend: async request => {
      const run = await runtime.runWorkspaceAgentBackend({
        workspace_id: request.workspaceId, agent_session_id: request.agentSessionId,
        requester_session_id: request.requesterSessionId, reminder: request.reminder,
      }, { window: 'main', webview: 'main' });
      return { messageId: run.message_id };
    },
  });
  const closing = storage.enterMaintenance(['chat_v2']);
  try {
    await Promise.race([draining, closing]);
    const result = await tool.execute({ id: 'call', name: 'builtin-workspace_create_agent',
      arguments: { workspace_id: ws, initial_task: 'late' } });
    expect.soft(result).toMatchObject({ success: false, error: expect.stringMatching(/maintenance/) });
    expect.soft(host.ctx.chatSession.database.getConn().pluck('SELECT COUNT(*) FROM chat_v2_sessions')).toBe(2);
    expect.soft(host.ctx.agentWorkspace.listAgents(ws)).toHaveLength(2);
    expect.soft(host.ctx.agentWorkspace.getTaskManager(ws).listRecentTasks(10)).toHaveLength(1);
    expect.soft(host.ctx.agentWorkspace.listMessages(ws, 100)).toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    pipeline.resolve('done');
    (await closing).release();
  }
});

it('does not sweep or restore workers during a drain and retries normally afterwards', async () => {
  const { host, ws, storage, pipeline, create, draining, execute } = await fixture();
  await create('active');
  const coordinator = host.ctx.agentWorkspace;
  const manager = coordinator.getTaskManager(ws);
  const pending = newSubagentTask(ws, 'pending', null, 'resume');
  const orphan = newSubagentTask(ws, 'orphan', null, 'lost');
  for (const task of [pending, orphan]) {
    const id = task.agentSessionId;
    host.ctx.chatSession.createSession(Object.assign(newSession(id, 'agent'), { metadata: { parent_session_id: 'owner' } }));
    coordinator.registerAgent(ws, id, 'worker', null, null);
    manager.createTask(task);
  }
  manager.markRunning(orphan.id);
  coordinator.sendMessage(ws, 'owner', 'pending', 'task', 'resume');
  const restore = () => host.invoke('workspace_restore_executions', { sessionId: 'owner', workspaceId: ws });
  const closing = storage.enterMaintenance(['chat_v2']);
  try {
    await Promise.race([draining, closing]);
    const response = await restore().catch(error => String(error));
    expect.soft(response).toEqual(expect.stringMatching(/maintenance/));
    expect.soft(manager.getTask(orphan.id)?.status).toBe('running');
    expect(manager.getTask(pending.id)?.status).toBe('pending');
    expect(coordinator.pendingInboxCount(ws, 'pending')).toBe(1);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    pipeline.resolve('done');
    (await closing).release();
  }
  await expect(restore()).resolves.toMatchObject({ restored_agent_ids: ['pending'], unknown_tasks: [{ task_id: orphan.id }] });
  await vi.waitFor(() => expect(manager.getTask(pending.id)?.status).toBe('completed'));
  expect(execute).toHaveBeenCalledTimes(2);
});

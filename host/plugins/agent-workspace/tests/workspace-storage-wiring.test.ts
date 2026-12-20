import { expect, it } from 'vitest';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspaceHost } from './host-support.ts';

it('never creates a workspace on lookup or recreates a removed one after maintenance', async () => {
  const { host, storage } = await createWorkspaceHost();
  const coordinator = host.ctx.agentWorkspace;
  const file = (id: string) => join(storage.locations.activeDir, 'workspaces', `ws_${id}.db`);
  try {
    expect((await storage.migrations.runAll()).success).toBe(true);
    const kept = coordinator.createWorkspace('creator', 'retained');
    const removed = coordinator.createWorkspace('creator', 'closed by sync');
    await coordinator.enterMaintenanceMode();
    renameSync(file(removed.id), file(removed.id) + '.preserved');
    coordinator.exitMaintenanceMode();
    expect(coordinator.getWorkspace(kept.id)?.name).toBe('retained');
    for (const id of [removed.id, 'not_yet_downloaded']) {
      expect.soft(existsSync(file(id))).toBe(false);
      expect.soft(coordinator.getWorkspace(id)).toBeNull();
      expect.soft(() => coordinator.listAgents(id)).toThrow('Workspace not found');
      expect.soft(existsSync(file(id))).toBe(false);
    }
    await coordinator.enterMaintenanceMode();
    renameSync(file(removed.id) + '.preserved', file(removed.id));
    coordinator.exitMaintenanceMode();
    expect(coordinator.getWorkspace(removed.id)?.name).toBe('closed by sync');
  } finally {
    await coordinator.enterMaintenanceMode();
    storage.dispose();
    await host.dispose();
  }
});

it('liveExecutor preserves the real SQLite receiver across maintenance and reopen', async () => {
  const { host, storage } = await createWorkspaceHost();
  const coordinator = host.ctx.agentWorkspace;
  try {
    const migration = await storage.migrations.runAll();
    expect(migration.success).toBe(true);
    const workspace = coordinator.createWorkspace('coordinator', 'receiver regression');
    coordinator.registerAgent(workspace.id, 'coordinator', 'coordinator', null, null);
    coordinator.registerAgent(workspace.id, 'worker', 'worker', null, null);
    const message = coordinator.sendMessage(workspace.id, 'worker', 'coordinator', 'result', 'done');
    expect(coordinator.peekInbox(workspace.id, 'coordinator').map(value => value.id)).toEqual([message.id]);
    await coordinator.enterMaintenanceMode();
    expect(() => coordinator.listAgents(workspace.id)).toThrow();
    coordinator.exitMaintenanceMode();
    expect(coordinator.listAgents(workspace.id).map(value => value.sessionId).sort()).toEqual(['coordinator', 'worker']);
    expect(coordinator.drainInbox(workspace.id, 'coordinator', 1).map(value => value.id)).toEqual([message.id]);
    expect(coordinator.pendingInboxCount(workspace.id, 'coordinator')).toBe(0);
    coordinator.closeWorkspace(workspace.id);
    expect(coordinator.getWorkspace(workspace.id)?.status).toBe('completed');
    coordinator.closeWorkspace(workspace.id);
  } finally {
    await coordinator.enterMaintenanceMode();
    storage.dispose();
    await host.dispose();
  }
});

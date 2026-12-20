import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecutionContext, ToolCall } from '../../chat/api.ts';
import {
  ClaudeAdapter,
  CodexAdapter,
  GenericCliAdapter,
  LineStreamSplitter,
  OpenCodeAdapter,
  PiAdapter,
} from '../src/adapters/index.ts';
import type {
  AdapterRegistryPort,
  DetectedCliAgent,
  ExternalCodingAdapter,
  ExternalTurnStartInput,
  MeshBridgeServerPort,
  MeshBridgeTokenScope,
  McpInjectionSpec,
  NormalizedRuntimeEvent,
} from '../src/contracts.ts';
import { MeshMcpServer } from '../src/mesh-mcp-server.ts';
import { MeshOrchestrator } from '../src/orchestrator.ts';
import { ConcreteAdapterRegistryPort, ConcreteMeshBridgeServerPort } from '../src/port-adapters.ts';
import {
  ProcessTreeSupervisor,
  type ProcessSpawnPort,
  type SpawnedProcessLike,
} from '../src/process-tree.ts';
import { AgentMeshToolExecutor } from '../src/tools.ts';

class SimulatedChildProcess extends EventEmitter implements SpawnedProcessLike {
  readonly pid = 55_123;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly writtenStdinLines: string[] = [];
  private readonly splitter: LineStreamSplitter;

  constructor(onStdinLine?: (line: string, proc: SimulatedChildProcess) => void) {
    super();
    this.splitter = new LineStreamSplitter((line) => {
      this.writtenStdinLines.push(line);
      onStdinLine?.(line, this);
    });
    this.stdin.on('data', (chunk: Buffer | string) => this.splitter.feed(chunk));
    this.stdin.on('end', () => this.splitter.flush());
  }

  emitStdoutJson(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  finishProcess(code = 0): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }

  kill(): boolean {
    this.killed = true;
    this.finishProcess(0);
    return true;
  }
}

async function drainEvents<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const ev of stream) events.push(ev);
  return events;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dstu-mesh-ro-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('end-to-end mesh_delegate_agent(readOnly: true) enforcement', () => {
  it('propagates readOnly: true to token scope, ignores remembered write approvals, hard-rejects write approvals & meshClaimFiles', async () => {
    const rootPath = await makeTempDir();
    const issuedScopes: MeshBridgeTokenScope[] = [];
    const adapterApprovalDecisions: Array<{
      threadId: string;
      requestId: string;
      approved: boolean;
      reason?: string;
    }> = [];
    const seenStartInputs: ExternalTurnStartInput[] = [];

    let resolveFirstTurnApproval: (() => void) | null = null;
    let triggerReadOnlyApproval = false;

    const fakeAdapter: ExternalCodingAdapter = {
      kind: 'claude',
      capabilities: {
        streamingEvents: true,
        midTurnSteer: true,
        interrupt: true,
        approvalCallback: true,
        sessionResume: true,
        sessionFork: false,
        nativeSubagentTree: false,
        backgroundTaskEvents: false,
        mcpInjection: true,
      },
      async *startOrResumeTurn(input: ExternalTurnStartInput): AsyncIterable<NormalizedRuntimeEvent> {
        seenStartInputs.push(input);
        yield { type: 'session_bound', externalSessionId: `ext-${input.threadId}` };
        if (!triggerReadOnlyApproval) {
          const waitDecision = new Promise<void>((resolve) => {
            resolveFirstTurnApproval = resolve;
          });
          yield {
            type: 'approval_requested',
            requestId: 'req-write-1',
            toolName: 'Edit',
            targetPath: 'src/app.ts',
            reason: 'Edit app',
          };
          await waitDecision;
        } else {
          // Read-only turn: request Edit (even though Edit was remembered in session!) AND Bash command!
          yield {
            type: 'approval_requested',
            requestId: 'req-ro-edit',
            toolName: 'Edit',
            targetPath: 'src/app.ts',
            reason: 'Attempt write in read-only turn',
          };
          yield {
            type: 'approval_requested',
            requestId: 'req-ro-bash',
            toolName: 'Bash',
            command: 'rm -rf src',
            reason: 'Attempt shell exec in read-only turn',
          };
          await new Promise((r) => setTimeout(r, 20));
        }
        yield { type: 'assistant_delta', text: input.readOnly ? 'read-only review ok' : 'write turn ok' };
        yield { type: 'turn_settled', summary: 'done' };
      },
      async interrupt() {},
      async respondApproval(threadId, requestId, decision) {
        adapterApprovalDecisions.push({ threadId, requestId, ...decision });
        if (requestId === 'req-write-1') {
          resolveFirstTurnApproval?.();
        }
        return true;
      },
    };

    const detected: DetectedCliAgent = {
      id: 'claude',
      kind: 'claude',
      name: 'Claude',
      displayName: 'Claude',
      command: 'claude',
      installed: true,
      authenticated: true,
      version: '1.0.0',
      executablePath: '/usr/local/bin/claude',
      authHint: null,
      capabilities: fakeAdapter.capabilities,
    };

    const adapters: AdapterRegistryPort = {
      probeAgents: async () => [detected],
      getAdapter: () => fakeAdapter,
    };

    const bridgeServer: MeshBridgeServerPort = {
      async issueAgentSession(scope: MeshBridgeTokenScope): Promise<McpInjectionSpec> {
        issuedScopes.push({ ...scope });
        return {
          httpUrl: 'http://127.0.0.1:0/mcp',
          bearerToken: `tok-${scope.threadId}`,
          shimBinDir: rootPath,
          envVars: scope.readOnly ? { DSTU_MESH_READ_ONLY: '1' } : {},
        };
      },
      revokeAgentSession() {},
      dispose() {},
    };

    // Git/FS preflight may still be running when startTurn returns. A decision before
    // approval_requested is correctly rejected, leaving the fake adapter waiting forever.
    let signalApproval!: (threadId: string) => void;
    const approvalReady = new Promise<string>((resolve) => { signalApproval = resolve; });
    const orchestrator = new MeshOrchestrator({
      inMemoryDb: true,
      adapters,
      bridgeServer,
      emitEvent(event) {
        if (event.type === 'approval_requested' && event.approval.requestId === 'req-write-1') {
          signalApproval(event.threadId);
        }
      },
    });

    try {
      orchestrator.setWorkspaceBinding({ chatSessionId: 'chat-ro', rootPath });

      // Step 1: Run a writable turn and remember session approval for `Edit`.
      const writeTurn = await orchestrator.startTurn({
        chatSessionId: 'chat-ro',
        agentId: 'claude',
        prompt: 'Edit src/app.ts',
        readOnly: false,
      });
      expect(await approvalReady).toBe(writeTurn.threadId);
      const receipt = await orchestrator.respondApproval({
        threadId: writeTurn.threadId,
        requestId: 'req-write-1',
        approved: true,
        scope: 'session',
      });
      expect(receipt.delivered).toBe(true);
      await orchestrator.waitForThreadIdle(writeTurn.threadId);
      expect(issuedScopes[0]?.readOnly).toBe(false);

      // Step 2: Run `mesh_delegate_agent({ readOnly: true })` via AgentMeshToolExecutor.
      triggerReadOnlyApproval = true;
      const executor = new AgentMeshToolExecutor(orchestrator);
      const execCtx = {
        session_id: 'chat-ro',
        block_id: 'blk-ro',
        cancellation_token: null,
        emitToolCallStart: () => {},
        emitToolCallEnd: () => {},
        emitToolCallError: () => {},
      } as unknown as ExecutionContext;

      const res = (await executor.execute(
        {
          id: 'call-ro-1',
          name: 'mesh_delegate_agent',
          arguments: { agent: 'claude', prompt: 'Review architecture', readOnly: true },
        } satisfies ToolCall,
        execCtx,
      )) as { success: boolean; output: { assistantText: string; threadId: string } };

      expect(res.success).toBe(true);
      expect(res.output.assistantText).toContain('read-only review ok');

      // Token scope received readOnly: true
      expect(issuedScopes[1]?.readOnly).toBe(true);
      expect(seenStartInputs[1]?.readOnly).toBe(true);

      // Both Edit (despite session-level remembered approval!) and Bash were hard-rejected
      const roEditDecision = adapterApprovalDecisions.find((d) => d.requestId === 'req-ro-edit');
      const roBashDecision = adapterApprovalDecisions.find((d) => d.requestId === 'req-ro-bash');
      expect(roEditDecision).toMatchObject({ approved: false });
      expect(roEditDecision?.reason).toContain('read-only');
      expect(roBashDecision).toMatchObject({ approved: false });
      expect(roBashDecision?.reason).toContain('read-only');

      // Step 3: Bridge callback `meshClaimFiles` hard-rejects read-only scopes
      const callbacks = orchestrator.createBridgeCallbacks();
      await expect(
        callbacks.meshClaimFiles(
          {
            chatSessionId: 'chat-ro',
            agentId: 'claude',
            rosterName: 'claude',
            threadId: res.output.threadId,
            rootPath,
            readOnly: true,
          },
          { paths: ['src/app.ts'] },
        ),
      ).rejects.toThrow(/AGENT_MESH_READ_ONLY_VIOLATION/);
      expect((await orchestrator.getSessionSnapshot('chat-ro')).fileLeases).toHaveLength(0);
    } finally {
      await orchestrator.dispose();
    }
  });

  it('enforces readOnly on MeshMcpServer (omits mesh_claim_files from tools/list and rejects tools/call)', async () => {
    const rootPath = await makeTempDir();
    const server = new MeshMcpServer({
      callbacks: {
        postBoard: () => ({ ok: true }),
        readBoard: () => ({ messages: [] }),
        askPeer: () => ({ ok: true }),
        handoff: () => ({ ok: true }),
        claimFiles: () => ({ granted: true }),
        releaseFiles: () => ({ released: 0 }),
        park: () => ({ acknowledged: true }),
        readStudyContext: () => ({ content: '', sources: [] }),
      },
    });
    const started = await server.start();
    try {
      const roToken = server.issueAgentToken({
        chatSessionId: 'chat-mcp-ro',
        agentId: 'codex',
        rosterName: 'codex',
        threadId: 'thread-ro',
        rootPath,
        readOnly: true,
      });

      const listRes = await fetch(started.mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${roToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      expect(listJson.result.tools.some((t) => t.name === 'mesh_claim_files')).toBe(false);
      expect(listJson.result.tools.some((t) => t.name === 'mesh_read_board')).toBe(true);

      const callRes = await fetch(started.apiCallUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${roToken}`,
        },
        body: JSON.stringify({ tool: 'mesh_claim_files', args: { paths: ['src/index.ts'] } }),
      });
      expect(callRes.ok).toBe(false);
      const errBody = await callRes.text();
      expect(errBody).toContain('AGENT_MESH_READ_ONLY_VIOLATION');
    } finally {
      await server.stop();
    }
  });

  it('ConcreteMeshBridgeServerPort injects DSTU_MESH_READ_ONLY=1 when scope.readOnly is true', async () => {
    const rootPath = await makeTempDir();
    const bridge = new ConcreteMeshBridgeServerPort();
    try {
      const spec = await bridge.issueAgentSession({
        chatSessionId: 'chat-env',
        agentId: 'claude',
        rosterName: 'claude',
        threadId: 'thr-env-ro',
        rootPath,
        readOnly: true,
      });
      expect(spec.envVars?.DSTU_MESH_READ_ONLY).toBe('1');
    } finally {
      await bridge.dispose();
    }
  });

  it('passes read-only sandbox flags to Claude, Codex (app-server + exec), OpenCode, Pi, and Generic CLI adapters (and forwards via ConcreteAdapterRegistryPort)', async () => {
    const rootPath = await makeTempDir();
    const spawns: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; stdinLines: string[] }> = [];

    const spawnPort: ProcessSpawnPort = (command, args, options) => {
      const record = {
        command,
        args: [...args],
        env: { ...(options.env ?? {}) },
        stdinLines: [] as string[],
      };
      spawns.push(record);
      const proc = new SimulatedChildProcess((line, p) => {
        record.stdinLines.push(line);
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        // Codex app-server handshake
        if (parsed && typeof parsed.method === 'string' && parsed.id !== undefined) {
          if (parsed.method === 'initialize') {
            p.emitStdoutJson({ jsonrpc: '2.0', id: parsed.id, result: { serverInfo: { name: 'codex' } } });
          } else if (parsed.method === 'thread/start') {
            p.emitStdoutJson({ jsonrpc: '2.0', id: parsed.id, result: { thread: { id: 'codex-thr-ro' } } });
          } else if (parsed.method === 'turn/start') {
            p.emitStdoutJson({ jsonrpc: '2.0', id: parsed.id, result: { turn: { id: 'codex-turn-ro' } } });
            p.emitStdoutJson({ jsonrpc: '2.0', method: 'turn/completed', params: {} });
            queueMicrotask(() => p.finishProcess(0));
          }
          return;
        }
        // Claude / Pi stdin prompt
        if (parsed && (parsed.type === 'user' || parsed.type === 'prompt')) {
          if (parsed.type === 'user') {
            p.emitStdoutJson({ type: 'result', subtype: 'success', result: 'ok' });
          } else {
            p.emitStdoutJson({ type: 'agent_end' });
          }
          queueMicrotask(() => p.finishProcess(0));
        }
      });
      // Non-interactive CLIs (codex exec, opencode run, generic agy) finish immediately
      if (args.includes('exec') || args.includes('run') || command === 'agy') {
        queueMicrotask(() => {
          proc.emitStdoutJson({ type: 'assistant_delta', text: 'ok' });
          proc.finishProcess(0);
        });
      }
      return proc;
    };

    const supervisor = new ProcessTreeSupervisor({ spawnPort, registerExitHook: false });
    const portRegistry = new ConcreteAdapterRegistryPort({
      supervisorOptions: { spawnPort, registerExitHook: false },
    });

    try {
      // 1) ClaudeAdapter via ConcreteAdapterRegistryPort (verifies port-adapters.ts forwards readOnly!)
      const wrappedClaude = portRegistry.getAdapter('claude')!;
      const claudeStream = await wrappedClaude.startOrResumeTurn({
        threadId: 'thr-claude-ro',
        cwd: rootPath,
        prompt: 'Audit auth module',
        readOnly: true,
      });
      if (claudeStream && Symbol.asyncIterator in Object(claudeStream)) {
        await drainEvents(claudeStream as AsyncIterable<unknown>);
      }
      const claudeSpawn = spawns.at(-1)!;
      expect(claudeSpawn.args).toContain('--permission-mode');
      expect(claudeSpawn.args).toContain('plan');
      expect(claudeSpawn.args).toContain('--disallowedTools');
      const disallowedIdx = claudeSpawn.args.indexOf('--disallowedTools');
      expect(claudeSpawn.args[disallowedIdx + 1]).toContain('Edit,Write,MultiEdit,NotebookEdit');
      expect(claudeSpawn.env.DSTU_MESH_READ_ONLY).toBe('1');

      // 2) CodexAdapter (app-server mode)
      const codexApp = new CodexAdapter({ command: 'codex', processSupervisor: supervisor });
      await drainEvents(
        codexApp.startOrResumeTurn({
          threadId: 'thr-codex-app-ro',
          cwd: rootPath,
          prompt: 'Inspect parser',
          readOnly: true,
        }),
      );
      const codexAppSpawn = spawns.at(-1)!;
      const sandboxIdx = codexAppSpawn.args.indexOf('--sandbox');
      expect(sandboxIdx).toBeGreaterThanOrEqual(0);
      expect(codexAppSpawn.args[sandboxIdx + 1]).toBe('read-only');
      expect(codexAppSpawn.env.DSTU_MESH_READ_ONLY).toBe('1');
      const threadStartLine = codexAppSpawn.stdinLines.find((l) => l.includes('"thread/start"'));
      expect(threadStartLine).toContain('"sandbox":"read-only"');

      // 3) CodexAdapter (exec fallback mode)
      const codexExec = new CodexAdapter({
        command: 'codex',
        processSupervisor: supervisor,
        preferExecFallback: true,
      });
      await drainEvents(
        codexExec.startOrResumeTurn({
          threadId: 'thr-codex-exec-ro',
          cwd: rootPath,
          prompt: 'Inspect parser',
          readOnly: true,
        }),
      );
      const codexExecSpawn = spawns.at(-1)!;
      const execSandboxIdx = codexExecSpawn.args.indexOf('--sandbox');
      expect(execSandboxIdx).toBeGreaterThanOrEqual(0);
      expect(codexExecSpawn.args[execSandboxIdx + 1]).toBe('read-only');
      expect(codexExecSpawn.env.DSTU_MESH_READ_ONLY).toBe('1');

      // 4) OpenCodeAdapter (CLI mode)
      const opencodeCli = new OpenCodeAdapter({ command: 'opencode', processSupervisor: supervisor });
      await drainEvents(
        opencodeCli.startOrResumeTurn({
          threadId: 'thr-opencode-ro',
          cwd: rootPath,
          prompt: 'Inspect schema',
          readOnly: true,
        }),
      );
      const opencodeSpawn = spawns.at(-1)!;
      const agentIdx = opencodeSpawn.args.indexOf('--agent');
      expect(agentIdx).toBeGreaterThanOrEqual(0);
      expect(opencodeSpawn.args[agentIdx + 1]).toBe('plan');
      expect(JSON.parse(opencodeSpawn.env.OPENCODE_CONFIG_CONTENT ?? '{}')).toMatchObject({
        permission: { edit: 'deny', bash: 'deny', todowrite: 'deny' },
      });
      expect(JSON.parse(opencodeSpawn.env.OPENCODE_CONFIG_CONTENT ?? '{}').permission).not.toHaveProperty('write');

      // 5) PiAdapter
      const piAdapter = new PiAdapter({ command: 'pi', processSupervisor: supervisor });
      await drainEvents(
        piAdapter.startOrResumeTurn({
          threadId: 'thr-pi-ro',
          cwd: rootPath,
          prompt: 'Inspect types',
          readOnly: true,
        }),
      );
      const piSpawn = spawns.at(-1)!;
      const toolsIdx = piSpawn.args.indexOf('--tools');
      expect(toolsIdx).toBeGreaterThanOrEqual(0);
      expect(piSpawn.args[toolsIdx + 1]).toBe('read,grep,find,ls');
      expect(piSpawn.env.DSTU_MESH_READ_ONLY).toBe('1');
      expect(piSpawn.stdinLines.some((l) => l.includes('READ-ONLY MODE'))).toBe(true);

      // 6) GenericCliAdapter (`agy`)
      const agyAdapter = new GenericCliAdapter({ driver: 'agy', processSupervisor: supervisor });
      await drainEvents(
        agyAdapter.startOrResumeTurn({
          threadId: 'thr-agy-ro',
          cwd: rootPath,
          prompt: 'Inspect docs',
          readOnly: true,
        }),
      );
      const agySpawn = spawns.at(-1)!;
      expect(agySpawn.env.DSTU_MESH_READ_ONLY).toBe('1');
      expect(agySpawn.args.some((a) => a.includes('READ-ONLY MODE'))).toBe(true);

      expect(typeof ClaudeAdapter).toBe('function');
    } finally {
      await portRegistry.dispose();
      await supervisor.dispose();
    }
  });
});

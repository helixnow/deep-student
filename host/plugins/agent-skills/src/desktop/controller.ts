import type { WindowRef } from '../../../../kernel/api.ts';
import type { ExecutionContext, ToolCall, ToolExecutor, ToolResultInfo } from '../../../chat/api.ts';
import {
  actionParameters, describeDraft, desktopSchemas, DESKTOP_TOOLS, draftSchema, parameters,
  type DesktopOffer, type DesktopSession, type NativeClient, type NativeFrame, type NativeWindow,
  type Observation, type Snapshot,
} from './contract.ts';

interface SharedWindow {
  ref: string;
  target: NativeWindow;
  edit: boolean;
  observation?: { id: string; frame: Snapshot; model: Observation };
}

interface Session {
  id: string;
  modelId: string;
  modelScope?: string;
  message: string | null;
  grants: Map<string, SharedWindow>;
  input: boolean;
  animate: boolean;
  preview: boolean;
  active: string | null;
  operation: string | null;
  controller: AbortController;
  additionalRequestsDeclined?: boolean;
  pending?: { reason: string; resolve(window: SharedWindow | null): void };
  paused?: { promise: Promise<boolean>; resolve: (returned: boolean) => void };
  handoff?: DesktopOffer['handoff'];
}

/** The visible composer may receive a question. This does not create a sharing session. */
interface Composer {
  id: string;
  modelId: string;
  invitation?: { message: string; scope: string };
  closed?: string;
}

function local(window: WindowRef | null): boolean {
  return window?.window === 'main' && window.webview === 'main' && (window.origin ?? 'local') === 'local';
}
function describe(window: SharedWindow) {
  const { app, title } = window.target;
  return { ref: window.ref, app, title, edit: window.edit };
}
function validImage(frame: NativeFrame) {
  if (!(frame.width > 0 && frame.height > 0) || !frame.jpeg?.startsWith('/9j/')) throw new Error('capture_failed');
}

/**
 * One owner per physical desktop. Window references are capabilities issued by a local picker,
 * never a PID, filename, shell command or a window title supplied by the model.
 */
export class DesktopController implements DesktopSession, ToolExecutor {
  private session: Session | null = null;
  private composer: Composer | null = null;
  private lastCapture: Promise<void> = Promise.resolve();
  private sequence = 0;
  private readonly native: NativeClient;
  private readonly publish: (status: unknown) => void;
  constructor(native: NativeClient, publish: (status: unknown) => void) {
    this.native = native;
    this.publish = publish;
  }

  private state(session: Session) {
    return { sessionId: session.id, modelId: session.modelId, active: session.active, windows: [...session.grants.values()].map(describe),
      input: session.input, animate: session.animate, preview: session.preview,
      operation: session.operation, request: session.pending?.reason ?? null,
      paused: !!session.paused, running: session.message !== null };
  }

  private changed(session: Session): void {
    if (this.session === session) this.publish(this.state(session));
  }

  // Preview and model observation can overlap while closing the picker. ScreenCaptureKit
  // can disconnect concurrent helper processes, so allow only one active capture.
  private capture<T extends NativeFrame>(op: 'preview' | 'observe', target: string, signal: AbortSignal): Promise<T> {
    const capture = this.lastCapture.then(() => {
      signal.throwIfAborted();
      return this.native<T>({ op, target }, signal);
    });
    this.lastCapture = capture.then(() => undefined, () => undefined);
    return capture;
  }

  private start(id: string, modelId: string, message: string | null): Session {
    const session: Session = { id, modelId, message, grants: new Map(), input: false, preview: true, animate: true,
      active: null, operation: null, controller: new AbortController() };
    this.session = session;
    return session;
  }

  stop(): void {
    const old = this.session;
    this.session = null;
    if (!old) return;
    if (this.composer?.id === old.id && old.message) {
      this.composer.closed = old.message;
      delete this.composer.invitation;
    }
    old.controller.abort('desktop_stopped');
    old.paused?.resolve(false);
    old.pending?.resolve(null);
    old.grants.clear();
    this.publish(null);
  }

  /** Only registered as a local desktop command. There is no model tool for granting access. */
  async control(source: WindowRef, sessionId: string, request: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!local(source) || !sessionId) throw new Error('desktop_local_only');
    const command = parameters(request);
    const current = this.session;
    switch (command.op) {
      case 'connect': {
        const modelId = command.modelId;
        if (current?.id === sessionId && current.modelId !== modelId) this.stop();
        if (this.composer?.id !== sessionId || this.composer.modelId !== modelId) {
          this.composer = typeof modelId === 'string' && modelId ? { id: sessionId, modelId } : null;
        }
        if (this.session?.id !== sessionId) return null;
        this.changed(this.session);
        return this.state(this.session);
      }
      case 'disconnect': {
        if (this.composer?.id === sessionId) this.composer = null;
        if (current?.id === sessionId) this.stop();
        return null;
      }
      case 'state': {
        if (current?.id !== sessionId) return null;
        return this.state(current);
      }
      case 'permissions': return this.native({ op: 'status' }, signal);
      case 'request': {
        const p = command.permission;
        if (p !== 'accessibility' && p !== 'screenRecording') throw new Error('invalid_permission');
        return this.native({ op: 'request', permission: p }, signal);
      }
      case 'windows': return this.native({ op: 'windows' }, signal);
      case 'start': {
        if (current) throw new Error('desktop_busy');
        if (typeof command.id !== 'string' || !command.id) throw new Error('window_required');
        if (typeof command.modelId !== 'string' || !command.modelId) throw new Error('model_required');
        if (this.composer && (this.composer.id !== sessionId || this.composer.modelId !== command.modelId)) {
          throw new Error('model_required');
        }
        const session = this.start(sessionId, command.modelId, null);
        try {
          return await this.control(source, sessionId, { ...command, op: 'share' }, signal);
        } catch (error) {
          if (this.session === session) this.stop();
          throw error;
        }
      }
      case 'stop': {
        if (current?.id === sessionId) this.stop();
        return null;
      }
    }
    if (!current || current.id !== sessionId) throw new Error('desktop_off');
    if (command.op === 'pause') {
      if (!current.message || !current.grants.size || current.pending) throw new Error('desktop_busy');
      this.pause(current);
      return this.state(current);
    }
    if (command.op === 'resume') {
      if (!current.paused || !current.active) throw new Error('desktop_off');
      const instruction = command.instruction ?? '';
      if (typeof instruction !== 'string' || instruction.length > 1000) throw new Error('invalid_instruction');
      current.handoff = { target: current.active, instruction: instruction.trim() };
      current.paused.resolve(true);
      delete current.paused;
      this.changed(current);
      return this.state(current);
    }
    if (current.paused && command.op !== 'revoke') throw new Error('desktop_paused');
    const cancelled = current.controller.signal;
    const combined = signal ? AbortSignal.any([signal, cancelled]) : cancelled;
    if (command.op === 'describe') {
      // Resolve local approval labels from the exact observed window. Never trust labels
      // in model arguments or persist control names in the chat or approval event.
      const grant = current.grants.get(String(command.ref));
      const snapshot = grant?.observation;
      if (!grant || !snapshot || snapshot.id !== command.observation) throw new Error('observe_again');
      const item = typeof command.control === 'number' ? snapshot.frame.controls[command.control - 1] : undefined;
      return { window: grant.target.title || grant.target.app, control: item && !item.protected ? item.name : '' };
    }
    if (command.op === 'share') {
      if (command.modelId !== undefined && command.modelId !== current.modelId) throw new Error('model_required');
      const pending = current.pending;
      const { windows } = await this.native<{ windows: NativeWindow[] }>({ op: 'windows' }, combined);
      combined.throwIfAborted();
      if (pending !== current.pending) throw new Error('desktop_off');
      const target = windows.find(item => item.id === command.id);
      if (!target) throw new Error('window_closed');
      const existing = [...current.grants.values()].find(grant => grant.target.id === target.id);
      if (existing && existing.edit !== (command.edit === true)) this.interrupt(current);
      const ref = existing?.ref ?? 'w' + (++this.sequence);
      const grant = { target, ref, edit: command.edit === true };
      current.grants.set(ref, grant);
      if (![...current.grants.values()].some(g => g.edit)) current.input = false;
      current.active = ref;
      current.pending?.resolve(grant);
    } else if (command.op === 'decline') {
      // Keep existing windows available. Only the user can add another window for this task.
      if (current.pending && current.grants.size) current.additionalRequestsDeclined = true;
      current.pending?.resolve(null);
      if (!current.grants.size) { this.stop(); return null; }
    } else if (command.op === 'revoke') {
      const grant = current.grants.get(String(command.ref));
      if (grant) {
        this.interrupt(current);
        current.grants.delete(grant.ref);
        if (current.active === grant.ref) current.active = current.grants.keys().next().value ?? null;
        if (!current.grants.size) { this.stop(); return null; }
        if (![...current.grants.values()].some(g => g.edit)) current.input = false;
      }
    } else if (command.op === 'configure') {
      if (typeof command.input === 'boolean' && current.input !== command.input) {
        this.interrupt(current);
        current.input = command.input && [...current.grants.values()].some(g => g.edit);
      }
      if (typeof command.preview === 'boolean') current.preview = command.preview;
      if (typeof command.animate === 'boolean') current.animate = command.animate;
    } else if (command.op === 'focus') {
      if (!current.grants.has(String(command.ref))) throw new Error('window_required');
      current.active = String(command.ref);
    } else if (command.op === 'preview') {
      const grant = current.grants.get(String(command.ref));
      if (!grant || !current.preview || current.active !== grant.ref) throw new Error('preview_off');
      const frame = await this.capture<NativeFrame>('preview', grant.target.id, combined);
      combined.throwIfAborted();
      if (!current.preview || current.active !== grant.ref || current.grants.get(grant.ref) !== grant) throw new Error('preview_off');
      validImage(frame);
      return frame;
    } else throw new Error('invalid_request');
    this.changed(current);
    return this.state(current);
  }

  private interrupt(session: Session, reason = 'desktop_revoked'): void {
    session.controller.abort(reason);
    session.controller = new AbortController();
    for (const grant of session.grants.values()) delete grant.observation;
  }

  private pause(owner: Session): void {
    if (owner.paused || this.session !== owner) return;
    let resume!: (returned: boolean) => void;
    const promise = new Promise<boolean>(resolve => { resume = resolve; });
    owner.paused = { promise, resolve: resume };
    this.interrupt(owner, 'desktop_takeover');
    this.changed(owner);
  }

  waitForReturn(sessionId: string, messageId: string, signal: AbortSignal | null): Promise<boolean> | undefined {
    const owner = this.session;
    if (owner?.id !== sessionId || owner.message !== messageId || !owner.paused) return;
    const cancel = () => { if (this.session === owner) this.stop(); };
    const waiting = owner.paused.promise;
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    return waiting.finally(() => signal?.removeEventListener('abort', cancel));
  }

  offer(sessionId: string, messageId: string, modelId: string, window: WindowRef | null, modelScope: string): DesktopOffer | null {
    const owner = this.session;
    if (!messageId || !local(window)) return null;
    if (!owner) {
      const composer = this.composer;
      if (!composer || composer.id !== sessionId || composer.modelId !== modelId || composer.closed === messageId) return null;
      composer.invitation = { message: messageId, scope: modelScope };
      return { signal: null, schemas: [desktopSchemas[3]], observations: [] };
    }
    if (!owner.grants.size || owner.id !== sessionId || owner.paused) return null;
    if (owner.modelId !== modelId || (owner.modelScope !== undefined && owner.modelScope !== modelScope)
      || (owner.message !== null && owner.message !== messageId)) {
      this.stop();
      return null;
    }
    owner.modelScope = modelScope;
    if (owner.message !== messageId) {
      owner.message = messageId;
      this.changed(owner);
    }
    const observations = [...owner.grants.values()].flatMap(g => g.observation ? [g.observation.model] : []);
    const handoff = owner.handoff;
    delete owner.handoff;
    const available = owner.additionalRequestsDeclined
      ? desktopSchemas.filter(tool => tool.function.name !== DESKTOP_TOOLS[3])
      : desktopSchemas;
    return { signal: owner.controller.signal, handoff, observations,
      schemas: observations.length ? [...available, draftSchema] : available };
  }

  endTurn(sessionId: string, messageId: string): void {
    const owner = this.session;
    if (owner?.id === sessionId && (owner.message === messageId || owner.message === null)) this.stop();
    if (this.composer?.id === sessionId) {
      if (this.composer.invitation?.message === messageId) delete this.composer.invitation;
      if (this.composer.closed === messageId) delete this.composer.closed;
    }
  }

  /** Refuse ungranted or stale targets before presenting an approval for them. */
  review(sessionId: string, messageId: string, input: unknown): AbortSignal {
    const owner = this.session;
    if (!owner || owner.id !== sessionId || owner.message !== messageId) throw new Error('desktop_off');
    if (owner.paused) throw new Error('desktop_paused');
    const args = parameters(input);
    const grant = owner.grants.get(String(args.target));
    if (!grant) throw new Error('window_required');
    if (!grant.edit) throw new Error('view_only');
    if (!grant.observation || grant.observation.id !== args.observation) throw new Error('observe_again');
    actionParameters(args, grant.observation.frame, owner.input);
    return owner.controller.signal;
  }

  name(): string { return 'DesktopToolExecutor'; }
  canHandle(name: string): boolean { return DESKTOP_TOOLS.some(tool => tool === name); }
  concurrencyClass(): 'serial' { return 'serial'; }
  managesCancellation(): boolean { return true; }
  sensitivityLevel(name: string): 'low' | 'high' { return name === DESKTOP_TOOLS[2] ? 'high' : 'low'; }

  private requestWindow(owner: Session, reason: string, signal: AbortSignal) {
    return new Promise<SharedWindow | null>(resolve => {
      const cancel = () => finish(null);
      const finish = (window: SharedWindow | null) => {
        signal.removeEventListener('abort', cancel);
        delete owner.pending;
        this.changed(owner);
        resolve(window);
      };
      owner.pending = { reason, resolve: finish };
      signal.addEventListener('abort', cancel, { once: true });
      this.changed(owner);
      if (signal.aborted) cancel();
    });
  }

  private async run(call: ToolCall, ctx: ExecutionContext): Promise<unknown> {
    if (ctx.variant_id != null || ctx.execution_allowed_tools != null || !local(ctx.tryWindow()) || !this.canHandle(call.name)) {
      throw new Error('desktop_off');
    }
    ctx.cancellation_token?.throwIfAborted();
    const args = parameters(call.arguments);
    let owner = this.session;
    if (call.name === DESKTOP_TOOLS[3]) {
      if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 240) throw new Error('invalid_reason');
      const composer = this.composer;
      if (!owner && composer?.id === ctx.session_id && composer.invitation?.message === ctx.message_id) {
        owner = this.start(ctx.session_id, composer.modelId, ctx.message_id);
        owner.modelScope = composer.invitation.scope;
        delete composer.invitation;
      }
    }
    if (!owner || owner.id !== ctx.session_id || owner.message !== ctx.message_id) throw new Error('desktop_off');
    if (owner.paused) throw new Error('desktop_paused');
    if (owner.operation) throw new Error('desktop_busy');
    const controller = owner.controller;
    const signal = ctx.cancellation_token
      ? AbortSignal.any([controller.signal, ctx.cancellation_token]) : controller.signal;
    signal.throwIfAborted();
    if (call.name === DESKTOP_TOOLS[0]) {
      return { windows: [...owner.grants.values()].map(describe), systemInput: owner.input };
    }
    if (call.name === DESKTOP_TOOLS[3]) {
      if (owner.additionalRequestsDeclined) throw new Error('window_declined');
      owner.operation = 'request';
      try {
        const granted = await this.requestWindow(owner, args.reason as string, signal);
        if (!granted) throw new Error('window_declined');
        return describe(granted);
      } finally {
        owner.operation = null;
        if (!owner.grants.size && this.session === owner) this.stop();
        else this.changed(owner);
      }
    }
    const grant = owner.grants.get(String(args.target));
    if (!grant) throw new Error('window_required');
    const target = grant.target.id;
    owner.active = grant.ref;
    try {
      if (call.name === DESKTOP_TOOLS[1]) {
        owner.operation = 'observe';
        this.changed(owner);
        delete grant.observation;
        const frame = await this.capture<Snapshot>('observe', target, signal);
        signal.throwIfAborted();
        if (frame.window.id !== target || owner.grants.get(grant.ref) !== grant) throw new Error('window_changed');
        validImage(frame);
        grant.target = frame.window;
        const id = 'o' + (++this.sequence);
        const controls = frame.controls.map(({ path: _path, ...record }, index) => ({ control: index + 1, ...record }));
        const summary = { ...describe(grant), observation: id, front: frame.front,
          width: frame.width, height: frame.height, controlCount: controls.length, systemInput: owner.input };
        // Never put pixels or accessibility text into the persisted block or tool progress stream.
        grant.observation = { id, frame, model: { callId: call.id, jpeg: frame.jpeg,
          content: JSON.stringify({ ...summary, controls }) } };
        return summary;
      }
      if (call.name === DESKTOP_TOOLS[4]) {
        const snapshot = grant.observation;
        if (!snapshot || snapshot.id !== args.observation) throw new Error('observe_again');
        const draft = describeDraft(args, snapshot.frame);
        this.stop();
        return draft;
      }
      if (!grant.edit) throw new Error('view_only');
      const snapshot = grant.observation;
      if (!snapshot || snapshot.id !== args.observation) throw new Error('observe_again');
      const action = actionParameters(args, snapshot.frame, owner.input);
      owner.operation = String(action.kind);
      this.changed(owner);
      // A submitted action consumes its observation even if transport fails after dispatch.
      delete grant.observation;
      const reply = await this.native<{ dispatched: boolean }>({ op: 'act', target, action, animate: owner.animate }, signal);
      signal.throwIfAborted();
      if (!reply.dispatched) throw new Error('result_unknown');
      return { target: grant.ref, dispatched: true, verified: false, next: 'Observe the window to verify the result.' };
    } catch (error) {
      if (error instanceof Error && error.message === 'user_active') this.pause(owner);
      throw error;
    } finally {
      owner.operation = null;
      this.changed(owner);
    }
  }

  async execute(call: ToolCall, ctx: ExecutionContext): Promise<ToolResultInfo> {
    const begin = performance.now();
    ctx.emitToolCallStart(call.name, call.arguments, call.id);
    const result: ToolResultInfo = { toolCallId: call.id, blockId: ctx.block_id, toolName: call.name,
      input: call.arguments, output: null, success: false };
    try {
      result.output = await this.run(call, ctx);
      result.success = true;
      ctx.emitToolCallEnd({ result: result.output });
    } catch (error) {
      const code = error instanceof Error ? error.message : 'native_failed';
      if (code === 'window_closed' && this.session?.id === ctx.session_id) {
        const owner = this.session;
        const ref = String(parameters(call.arguments).target);
        if (owner.grants.delete(ref)) {
          if (!owner.grants.size) this.stop();
          else {
            if (owner.active === ref) owner.active = owner.grants.keys().next().value ?? null;
            if (![...owner.grants.values()].some(g => g.edit)) owner.input = false;
            this.changed(owner);
          }
        }
      }
      result.error = code + (call.name === DESKTOP_TOOLS[2]
        ? '. Do not repeat input automatically. Check the current state before proceeding.'
        : '. Respect user decisions and stop if access was declined.');
      if (code === 'window_declined') {
        // A declined invitation is a completed decision. Do not show a retryable tool failure.
        result.output = { granted: false, desktopDecision: code };
        ctx.emitToolCallEnd({ result: result.output });
      } else ctx.emitToolCallError(result.error);
    }
    result.durationMs = Math.round(performance.now() - begin);
    ctx.saveToolBlock(result);
    return result;
  }
}

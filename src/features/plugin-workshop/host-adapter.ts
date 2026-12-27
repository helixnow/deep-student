import { primaryPlace, type WorkshopAction, type WorkshopActionResult, type WorkshopAdapter, type WorkshopInstalled, type WorkshopItem, type WorkshopPhase, type WorkshopPlace, type WorkshopProgress, type WorkshopSetting } from './types';

/** Poll interval while a work is being made (progress feels live) and otherwise. */
export const WORKSHOP_POLL_ACTIVE_MS = 600;
export const WORKSHOP_POLL_IDLE_MS = 2000;
/** An Agent edit (write_source without validate) older than this no longer holds the card in 「AI 正在改」. */
const AGENT_EDIT_STALE_MS = 15 * 60_000;

/** P3 workshop.md v1 wire contract. Kept separate from display state. */
export interface WorkshopCard {
  execution?: { mode: 'delegated'; stage: 'generating' | 'installing' | 'validating' | 'repairing' | 'complete' | 'blocked'; modelId?: string; reason?: string } | null;
  validation?: { version: string; revision: number; status: 'pending' | 'passed' | 'failed'; detail?: string; evidence?: string[] } | null;
  kind: 'dstu-plugin-workshop'; id: string; pluginId: string; sessionId: string;
  title: string; description: string; template: 'learning-tool' | 'host-tool';
  state: 'draft' | 'generating' | 'cancelled' | 'pending-confirmation' | 'installed' | 'failed' | 'revoked' | 'superseded';
  revision: number; version: string | null; capabilities: string[]; changes: string[];
  /** Capability lines the Host derived from the validated candidate (agent tools, network hosts, services). */
  declared?: string[];
  trust: 'full'; source: 'workshop'; risk: string;
  check: { ok: boolean; manifest: 'passed' | 'failed'; compile: 'passed' | 'failed'; lifecycle: 'passed' | 'failed' | 'not-run'; visual: 'not-verified'; errors: string[] } | null;
  error: string | null; previousVersion: string | null; createdAt: string; updatedAt: string;
  rollback?: 'not-needed' | 'restored' | 'failed';
  buildAttempt?: number;
  buildStage?: 'making' | 'checking' | null;
  buildFiles?: string[] | null;
  buildStep?: 'link' | 'compile' | 'load' | null;
  settings?: WorkshopSetting[];
  generationApproved?: boolean;
  agentEditing?: string | null;
  places?: WorkshopPlace[];
  /** Where it will probably be (recipe rules), before anything is built. */
  expectedPlaces?: WorkshopPlace[];
  /** The installed version, separate from the proposal in progress (absent on records older than the split). */
  installation?: WorkshopInstallation | null;
  /** The record revision at which the current proposal was made. */
  proposalRevision?: number;
  usableVersion?: string | null;
  lastGoodPackageDir?: string | null;
  lastFault?: string | null;
  boundSessions?: string[];
  limits?: string[];
  alternatives?: string[];
  builtinDifference?: string;
  estimate?: { minMinutes: number; maxMinutes: number };
  generation?: { startedAt?: string; durationMs?: number; tokens?: number; attempts?: number } | null;
}
export interface WorkshopInstallation { state: 'installed' | 'failed' | 'revoked'; version: string; previousVersion?: string | null }

/** Must be supplied by the real paired dstu.plugin-workshop UI context. */
export interface WorkshopRemote {
  reportFault?(id: string, error: string, version?: string): Promise<WorkshopCard>;
  reportValidation?(id: string, version: string, revision: number, outcome: { ok: boolean; detail?: string; evidence?: string[] }): Promise<WorkshopCard>;
  bindSession(id: string, revision: number, sessionId: string): Promise<WorkshopCard>;
  list(): Promise<WorkshopCard[]>;
  status(id: string): Promise<WorkshopCard>;
  create(id: string, revision: number, settings?: Record<string, string>): Promise<WorkshopCard>;
  cancel(id: string, revision: number): Promise<WorkshopCard>;
  install(id: string, revision: number): Promise<WorkshopCard>;
  revoke(id: string, revision: number): Promise<WorkshopCard>;
  restore(id: string, revision: number): Promise<WorkshopCard>;
  export(id: string): Promise<{ id: string; version: string; path: string; fileName?: string }>;
  /** Delete a never-installed work and its sources. */
  discard?(id: string, revision: number): Promise<unknown>;
  /** 「按新版重做」: a modification proposal with the original description. */
  redo?(id: string, revision: number): Promise<WorkshopCard>;
  /** 「把需求砍成最小版再试」: a new proposal keeping only the core of the request. */
  reduce?(id: string, revision: number): Promise<WorkshopCard>;
}

interface WorkshopPlugin {
  id: string; enabled: boolean; version?: string; source?: string;
  runtime?: string; state?: string; reason?: string;
  agentTools?: readonly { title: string }[];
}

export interface WorkshopManagerPort {
  list(): Promise<{ plugins: readonly WorkshopPlugin[] }>;
  setEnabled(id: string, enabled: boolean): Promise<{ ok: true } | { ok: false; code: string; detail?: string }>;
}

const phases: Record<WorkshopCard['state'], WorkshopPhase> = {
  draft: 'proposed', generating: 'generating', cancelled: 'cancelled',
  'pending-confirmation': 'ready', installed: 'installed', failed: 'failed', revoked: 'undone', superseded: 'superseded',
};
/** Proposal phases that still need the user or are being made. */
const OPEN_PHASES: readonly WorkshopPhase[] = ['proposed', 'ready', 'generating', 'editing', 'validating', 'installing'];

/**
 * The installed version as the Host acts on it (same rules as host/plugins/plugin-workshop/src/store.ts
 * `installationOf`): an install or uninstall as the latest step wins, then the recorded installation, then what an
 * older record implies (the last version seen running).
 */
export function workshopInstallation(card: WorkshopCard): WorkshopInstallation | null {
  const recorded = card.installation ?? null;
  if (card.state === 'installed') {
    const version = card.version ?? recorded?.version ?? '';
    return { previousVersion: recorded?.version !== version ? recorded?.version ?? null : recorded?.previousVersion ?? null,
      ...(recorded?.version === version ? recorded : {}), state: 'installed', version };
  }
  if (card.state === 'revoked') {
    const version = recorded?.version ?? card.usableVersion ?? card.version;
    return version ? { ...recorded, state: 'revoked', version } : null;
  }
  if (card.installation !== undefined) return recorded;
  const version = card.usableVersion ?? (card.lastGoodPackageDir ? card.version : null);
  if (!version) return null;
  const isolated = card.state === 'failed' && Boolean(card.lastFault) && card.error?.startsWith(card.lastFault!) === true;
  return { state: isolated ? 'failed' : 'installed', version, previousVersion: null };
}

/** Host-derived facts first, then the Agent's own wording; a line both wrote is shown once. */
export function workshopCapabilities(card: Pick<WorkshopCard, 'capabilities' | 'declared'>): string[] {
  return [...new Set([...(card.declared ?? []), ...card.capabilities].map(line => line.trim()).filter(Boolean))];
}

/** Progress in the user's words: building → checking itself → found a problem, fixing (try n). */
export function workshopProgress(card: Pick<WorkshopCard, 'state' | 'buildAttempt' | 'buildStage' | 'buildFiles' | 'buildStep' | 'error'>): WorkshopProgress | undefined {
  if (card.state !== 'generating') return undefined;
  const finished = card.buildAttempt ?? 0;
  const files = card.buildFiles?.length ? { files: [...card.buildFiles] } : {};
  // An attempt finished with problems and the next one is under way: that is a repair, numbered from the second try.
  if (finished > 0 && card.error && card.buildStage !== 'checking') return { stage: 'fixing', attempt: finished + 1, ...files };
  if (card.buildStage === 'checking') return { stage: 'checking', ...(card.buildStep ? { step: card.buildStep } : {}) };
  return { stage: 'making', ...files };
}

/** The Agent is editing a started work's source itself (honest card state instead of a stale decision). */
function agentEditing(card: Pick<WorkshopCard, 'state' | 'agentEditing'>, now = Date.now()): boolean {
  if (!card.agentEditing || !['draft', 'failed', 'cancelled'].includes(card.state)) return false;
  const since = Date.parse(card.agentEditing);
  return Number.isFinite(since) && now - since < AGENT_EDIT_STALE_MS;
}

/**
 * Where to find the work: what the Host detected in the built candidate; before a build, what the recipe rules expect
 * (marked 预计, see `placesExpected`). Old built cards carry neither: a learning tool is a desktop app, the only safe
 * guess. An unbuilt card without an expectation shows no line rather than a wrong one.
 */
function placesOf(card: WorkshopCard): { places?: WorkshopPlace[]; expected?: boolean } {
  if (card.places) return { places: card.places };
  if (card.expectedPlaces) return card.expectedPlaces.length ? { places: card.expectedPlaces, expected: true } : {};
  return card.template === 'learning-tool' && card.version ? { places: [{ kind: 'app', title: card.title }] } : {};
}

/**
 * `present` is whether the plugin manager lists the plugin. An installed work the manager no longer lists was
 * removed (for example uninstalled elsewhere): it is 已卸载, so the card never offers 打开 for something gone.
 */
export function workshopItem(card: WorkshopCard, enabled?: boolean, degradedReason?: string, present = true): WorkshopItem {
  const installation = workshopInstallation(card);
  const installed: WorkshopInstalled | undefined = installation ? {
    phase: installation.state === 'revoked' ? 'undone' : installation.state === 'failed' ? 'failed'
      : !present ? 'undone' : enabled === false || degradedReason !== undefined ? 'disabled' : 'installed',
    version: installation.version,
    ...(installation.previousVersion && installation.previousVersion !== installation.version ? { previousVersion: installation.previousVersion } : {}),
  } : undefined;
  // The proposal's own step; none while the latest step is an install / uninstall, or when the installed version is
  // what failed (a fault, not a proposal).
  const installationFault = card.state === 'failed' && installation?.state === 'failed';
  const executionPhase: WorkshopPhase | undefined = card.execution?.stage === 'validating' ? 'validating'
    : card.execution?.stage === 'installing' ? 'installing' : card.execution?.stage === 'blocked' ? 'failed' : undefined;
  const proposalPhase: WorkshopPhase | undefined = executionPhase ?? (card.state === 'installed' || card.state === 'revoked' || installationFault ? undefined
    : agentEditing(card) ? 'editing' : phases[card.state]);
  // Lists (manager, creations) show an open or failed proposal; otherwise what is installed.
  const showsProposal = !installed || (proposalPhase !== undefined && (OPEN_PHASES.includes(proposalPhase) || proposalPhase === 'failed'));
  const phase: WorkshopPhase = showsProposal ? proposalPhase ?? installed?.phase ?? phases[card.state] : installed!.phase;
  const { places, expected } = placesOf(card);
  const atInstalled = !showsProposal && installed;
  return {
    id: card.pluginId, proposalId: card.id, revision: card.revision, name: card.title,
    version: atInstalled ? installed.version : card.version ?? '',
    previousVersion: atInstalled ? installed.previousVersion : card.previousVersion ?? undefined,
    description: card.description, capabilities: workshopCapabilities(card), changes: card.changes, trust: card.trust,
    // Showing the installed version: its own problem (degraded reason, or the fault that turned it off), not an
    // older proposal's error. Showing a proposal: the proposal's error.
    phase, error: atInstalled ? degradedReason ?? (installed.phase === 'failed' ? card.error ?? undefined : undefined) : card.execution?.reason ?? card.error ?? undefined,
    ...(card.execution ? { execution: { ...card.execution } } : {}),
    ...(card.validation ? { validation: { ...card.validation } } : {}),
    rollback: card.rollback,
    progress: workshopProgress(card),
    ...(places ? { places } : {}),
    ...(expected && !card.version ? { placesExpected: true } : {}),
    ...(card.settings?.length ? { settings: card.settings.map(setting => ({ ...setting })) } : {}),
    ...(card.sessionId ? { sessionId: card.sessionId } : {}),
    ...(installed ? { installed } : {}),
    ...(proposalPhase ? { proposal: { phase: proposalPhase, ...(card.proposalRevision !== undefined ? { revision: card.proposalRevision } : {}) } } : {}),
    updatedAt: card.updatedAt,
    ...(card.limits?.length ? { limits: [...card.limits] } : {}),
    ...(card.alternatives?.length ? { alternatives: [...card.alternatives] } : {}),
    ...(card.builtinDifference ? { builtinDifference: card.builtinDifference } : {}),
    ...(card.estimate ? { estimate: { ...card.estimate } } : {}),
    ...(card.generation && card.generation.durationMs !== undefined ? { generation: {
      durationMs: card.generation.durationMs,
      ...(card.generation.tokens !== undefined ? { tokens: card.generation.tokens } : {}),
      ...(card.generation.attempts !== undefined ? { attempts: card.generation.attempts } : {}) } } : {}),
    ...(card.boundSessions?.length ? { boundSessions: [...card.boundSessions] } : {}),
  };
}

/**
 * The item as one chat card shows it. Each card belongs to the proposal it was made for (`viewRevision`, the record
 * revision when the AI proposed it). An older card keeps showing the installed version, with a line about the newer
 * proposal; a turned-down or replaced proposal reads so only on its own card, never on the cards before it.
 */
export function workshopCardView(item: WorkshopItem, viewRevision?: number): WorkshopItem {
  const { installed, proposal } = item;
  if (viewRevision === undefined || !proposal) return item;
  if (!installed) {
    // An earlier card must not inherit the settings or Stop button of a replacement proposal.
    if (proposal.revision === undefined || viewRevision >= proposal.revision) return item;
    return { ...item, phase: 'superseded', version: '', previousVersion: undefined, progress: undefined,
      execution: undefined, description: undefined, error: undefined, rollback: undefined, settings: undefined };
  }
  const own = proposal.revision !== undefined && viewRevision >= proposal.revision;
  const exact = proposal.revision !== undefined && viewRevision === proposal.revision;
  if (own && OPEN_PHASES.concat(['failed']).includes(proposal.phase)) return item;
  if (exact && (proposal.phase === 'cancelled' || proposal.phase === 'superseded')) return { ...item, phase: proposal.phase, version: '', previousVersion: undefined };
  const elsewhere = !own && OPEN_PHASES.concat(['failed']).includes(proposal.phase) ? proposal.phase : undefined;
  return { ...item, phase: installed.phase, version: installed.version, previousVersion: installed.previousVersion, progress: undefined,
    execution: undefined, rollback: undefined,
    error: installed.phase === 'failed' || installed.phase === 'disabled' ? item.error : undefined, ...(elsewhere ? { elsewhere } : {}) };
}

/**
 * `save` offers the system save dialog for an exported file (suggesting its readable name) and resolves to where the
 * user saved it, or null when they cancelled. When it fails the export stays at the Host path, which the card shows
 * with 「在文件夹中显示」 (`reveal`).
 */
export interface WorkshopFilesPort {
  save(path: string, fileName: string): Promise<string | null>;
  reveal?(path: string): Promise<void>;
}

export class HostWorkshopAdapter implements WorkshopAdapter {
  constructor(
    private readonly remote: WorkshopRemote,
    private readonly manager: WorkshopManagerPort,
    /** Open or try an installed work by what it adds: the app, the notes toolbar, or a phrase for the AI assistant. */
    private readonly onOpenPlugin?: (pluginId: string, place?: WorkshopPlace) => void | Promise<void>,
    /** A generation this adapter started finished (ready to install, or failed), even if no card is on screen. */
    private readonly onFinished?: (item: WorkshopItem) => void,
    /** The app's file service: a save dialog for 导出 and 「在文件夹中显示」. */
    private readonly files?: WorkshopFilesPort,
  ) {}

  /** 「在文件夹中显示」 for an exported file; absent when the app cannot reveal files here. */
  get reveal(): ((path: string) => Promise<void>) | undefined {
    const reveal = this.files?.reveal;
    return reveal ? (path: string) => reveal(path) : undefined;
  }

  /** True while the last read saw a work being made: the shared poll runs faster then. */
  private active = false;
  private readonly watching = new Set<string>();
  /** One poll for every card and list on screen (dispatching by id is each subscriber's own lookup in list()). */
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Concurrent list() calls (every subscriber refreshing on the same tick) share one Host read. */
  private inflight: Promise<WorkshopItem[]> | undefined;
  // A delayed status must not override a newer installation already seen by a poll.
  private readonly revisions = new Map<string, number>();

  private item(card: WorkshopCard, plugin: WorkshopPlugin | undefined): WorkshopItem {
    this.revisions.set(card.id, Math.max(card.revision, this.revisions.get(card.id) ?? 0));
    return workshopItem(card, plugin?.enabled, plugin?.state === 'degraded' ? plugin.reason : undefined, plugin !== undefined);
  }

  list(): Promise<WorkshopItem[]> {
    if (this.inflight) return this.inflight;
    const read = Promise.all([this.remote.list(), this.manager.list()]).then(([cards, inventory]) => {
      if (this.inflight === read) {
        this.active = cards.some(card => card.state === 'generating'
          || card.execution && !['complete', 'blocked'].includes(card.execution.stage));
        for (const card of cards) {
          if (card.execution && !['complete', 'blocked'].includes(card.execution.stage)) this.watch(card.id);
        }
      }
      return cards.map(card => this.item(card, inventory.plugins.find(entry => entry.id === card.pluginId)));
    });
    this.inflight = read;
    const clear = () => { if (this.inflight === read) this.inflight = undefined; };
    read.then(clear, clear);
    return read;
  }

  async get(id: string): Promise<WorkshopItem> {
    const [card, inventory] = await Promise.all([this.remote.status(id), this.manager.list()]);
    return this.item(card, inventory.plugins.find(entry => entry.id === card.pluginId));
  }

  private installation(displayed: WorkshopItem, card: WorkshopCard, plugin: WorkshopPlugin | undefined) {
    const item = this.item(card, plugin);
    // The verifier can update the installed card once while the user is opening it.
    const validation = card.validation;
    const verificationUpdate = card.state === 'installed' && displayed.revision !== undefined && card.revision === displayed.revision + 1
      && displayed.validation?.status === 'pending' && validation?.revision === displayed.validation.revision
      && validation.version === displayed.validation.version && validation.version === item.installed?.version
      && (validation.status === 'passed' || validation.status === 'pending' && validation.detail !== displayed.validation.detail);
    if (!plugin || card.id !== displayed.proposalId || card.pluginId !== displayed.id
      || this.revisions.get(card.id) !== card.revision || (card.revision !== displayed.revision && !verificationUpdate)
      || (plugin.source !== undefined && plugin.source !== 'workshop')
      || !item.installed || (item.installed.phase !== 'installed' && item.installed.phase !== 'disabled')
      || item.installed.version !== (displayed.installed?.version ?? displayed.version)
      || (plugin.version !== undefined && plugin.version !== item.installed.version)) {
      throw new Error('WORKSHOP_CONFLICT: installation changed; refresh status');
    }
    // A proposal may describe a different version. UI slots are discoverable, but tools have no view.
    const primary = primaryPlace(item);
    let place = card.version === item.installed.version ? primary : undefined;
    if (!primary || primary.kind === 'agentTool') {
      const tool = plugin.agentTools?.find(entry => entry.title.trim());
      place = tool ? { kind: 'agentTool', title: tool.title } : undefined;
    }
    return { item, phase: item.installed.phase, place, runtime: plugin.runtime ?? plugin.state };
  }

  subscribe(listener: () => void): () => void {
    // P3 exposes authoritative status reads, not a progress event: one shared poll for all subscribers, fast only
    // while a work is being made. Each tick notifies every subscriber; their list() calls share one Host read.
    this.listeners.add(listener);
    if (this.timer === undefined) this.schedule();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    };
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.listeners.size) return;
      for (const listener of [...this.listeners]) listener();
      this.schedule();
    }, this.active ? WORKSHOP_POLL_ACTIVE_MS : WORKSHOP_POLL_IDLE_MS);
  }

  /** Follow a started generation to its end in the background and report it once (see onFinished). */
  private watch(id: string): void {
    if (!this.onFinished || this.watching.has(id)) return;
    this.watching.add(id);
    const poll = async (): Promise<void> => {
      try {
        const item = await this.get(id);
        if (['generating', 'installing', 'validating'].includes(item.phase)) { setTimeout(() => { void poll(); }, 1500); return; }
        this.watching.delete(id);
        if (item.phase === 'ready' || item.phase === 'failed'
          || item.phase === 'installed' && item.validation?.status === 'passed' && item.validation.version === item.version) this.onFinished?.(item);
      } catch { this.watching.delete(id); }
    };
    setTimeout(() => { void poll(); }, 1500);
  }

  async act(action: WorkshopAction, item: WorkshopItem, input?: Record<string, string>): Promise<WorkshopActionResult> {
    let refresh = action !== 'export';
    try {
      const result = await this.perform(action, item, input);
      if (action === 'try' && (item.installed?.phase ?? item.phase) === 'installed') refresh = false;
      return result;
    } finally {
      // A poll started before a change cannot serve a newly opened card. Refresh other mounted
      // views against one shared read, including when the outcome of a request was uncertain.
      if (refresh) {
        this.inflight = undefined;
        for (const listener of [...this.listeners]) listener();
      }
    }
  }

  private async perform(action: WorkshopAction, item: WorkshopItem, input?: Record<string, string>): Promise<WorkshopActionResult> {
    const id = item.proposalId;
    if (action === 'export') {
      const exported = await this.remote.export(id);
      const exportName = exported.fileName ?? exported.path.split(/[\\/]/).pop() ?? 'plugin.dstuplugin';
      let exportPath = exported.path;
      if (this.files) {
        try {
          const saved = await this.files.save(exported.path, exportName);
          if (saved === null) return { item, exportName };
          exportPath = saved;
        } catch (error) {
          // No dialog here (or it failed): the file stays where the Host wrote it, under its readable name.
          console.warn('[plugin-workshop] save dialog unavailable; keeping the exported file in place', error);
        }
      }
      // Export never changes the work. A later status read must not obscure a completed save.
      return { item, exportPath, exportName };
    }
    if (action === 'try' || action === 'disable') {
      const displayed = item.installed?.phase ?? item.phase;
      if (displayed !== 'installed' && displayed !== 'disabled') throw new Error('WORKSHOP_CONFLICT: refresh status');
      const enable = action === 'try';
      const desired = enable ? 'installed' : 'disabled';
      // Open never authorizes enabling a plugin stopped elsewhere. Only an explicit toggle can write.
      let toggle = !enable || displayed === 'disabled';
      for (let attempt = 0; ; attempt++) {
        // The manager caches the profile revision for setEnabled. Read it last and use it without another await.
        const card = await this.remote.status(id);
        const { plugins } = await this.manager.list();
        const current = this.installation(item, card, plugins.find(entry => entry.id === item.id));
        if (toggle && current.phase !== desired) {
          const result = await this.manager.setEnabled(item.id, enable);
          if (result.ok === false && (result.code !== 'PROFILE_CONFLICT' || attempt > 0)) {
            throw new Error(result.detail ?? result.code);
          }
          // Recheck after a write. Only a profile conflict permits a second attempt.
          toggle = !result.ok;
          continue;
        }
        if (current.phase !== desired || (enable && current.runtime !== undefined && current.runtime !== 'running')) {
          throw new Error('WORKSHOP_CONFLICT: plugin state changed; refresh status');
        }
        if (enable) await this.onOpenPlugin?.(current.item.id, current.place);
        return { item: current.item };
      }
    }
    if (item.revision === undefined) throw new Error('WORKSHOP_CONFLICT: card has no revision; refresh it');
    // Installation and generation consent belongs to the exact proposal displayed to the user.
    switch (action) {
      case 'confirm':
        if (item.phase === 'proposed' || item.phase === 'failed') {
          // 开始做 (or 再试一次 after a setting could not be used): the user's approval to generate and test-load.
          await (input ? this.remote.create(id, item.revision, { ...input }) : this.remote.create(id, item.revision));
          this.watch(id);
        } else if (item.phase === 'ready') await this.remote.install(id, item.revision);
        else throw new Error(`WORKSHOP_STATE: cannot confirm in ${item.phase}`);
        break;
      case 'cancel': await this.remote.cancel(id, item.revision); break;
      case 'discard':
        if (!this.remote.discard) throw new Error('WORKSHOP_UNAVAILABLE: this Host cannot delete works');
        await this.remote.discard(id, item.revision);
        this.revisions.delete(id);
        return { removed: true };
      case 'redo':
        if (!this.remote.redo) throw new Error('WORKSHOP_UNAVAILABLE: this Host cannot redo works');
        await this.remote.redo(id, item.revision);
        break;
      case 'reduce':
        if (!this.remote.reduce) throw new Error('WORKSHOP_UNAVAILABLE: this Host cannot reduce works');
        await this.remote.reduce(id, item.revision);
        break;
      case 'bind':
        if (!input?.sessionId) throw new Error('WORKSHOP_INVALID: editing session is required');
        await this.remote.bindSession(id, item.revision, input.sessionId);
        break;
      case 'undo': await this.remote.revoke(id, item.revision); break;
      case 'restore': {
        // Verification can update the card while the menu is open. Refresh the revision only if the
        // installed release and the predecessor the user chose are still the same.
        const current = await this.get(id);
        if (current.revision === undefined || current.installed?.version !== item.installed?.version
          || current.installed?.previousVersion !== item.installed?.previousVersion
          || current.installed?.phase !== item.installed?.phase) {
          throw new Error('WORKSHOP_CONFLICT: restore target changed; refresh status');
        }
        await this.remote.restore(id, current.revision);
        break;
      }
    }
    return { item: await this.get(id) };
  }
}

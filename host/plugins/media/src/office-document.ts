import type { Context } from '@deepseek-ai/cordis';
import type { EditorDocument, EditorInfo, EditorPixels } from '@deepseek-ai/libreoffice-kit/editor';
import type {
  OfficeAction, OfficeFrame, OfficeOpened, OfficeSnapshot, OfficeState,
} from '../../../../contracts/office-document.ts';
import type { OfficeDocumentCommandArgs } from '../../../../contracts/ipc/generated/L18-media-docs.ts';
import type { CallContext } from '../../../kernel/api.ts';
import { AppError, CommandError } from '../../../platform/errors/api.ts';
import {
  convertOfficePdf, decodeOfficeBytes, encodeOfficeBytes,
  loadLibreOfficeKit, officeConversionSupported, resolveEnginePackage,
} from '../../../platform/native/office/libreoffice-runtime.ts';
import type { MediaPluginDeps } from './plugin-deps.ts';
import { editorInput, MAX_DOCUMENT_BYTES, validateOfficeRequest } from './office-document-request.ts';

const OPTIONS = {
  timeoutMs: 60_000,
  maxInputBytes: MAX_DOCUMENT_BYTES,
  maxOutputBytes: MAX_DOCUMENT_BYTES,
  resolveEnginePackage,
};
const MAX_PROCESSES = 5;
const MAX_PENDING = 32;
const GEOMETRY_EVENTS = new Set([0, 1, 2, 3, 4, 5, 6, 13, 14, 17]);

type OfficeReply = OfficeOpened | OfficeState | OfficeFrame | OfficeSnapshot |
  { base64: string; pageCount: number } | { native: boolean; convert: boolean } | null;

function fail(code: string): never {
  throw new CommandError(AppError.configuration(code));
}

function owner(call: CallContext): string {
  const { window, webview, origin } = call.source;
  if (origin !== undefined || window !== 'main' || webview !== 'main') fail('OFFICE_UNAUTHORIZED');
  // The local Web gateway replaces all client headers with its own connection id.
  const client = call.headers?.['x-dstu-office-client'];
  if (client !== undefined && !/^web-[0-9]{1,20}$/.test(client)) fail('OFFICE_UNAUTHORIZED');
  return client ?? webview;
}

async function capabilities() {
  try {
    const { discoverRuntime } = await loadLibreOfficeKit();
    const runtime = await discoverRuntime({ resolveEnginePackage });
    return { native: runtime.nativePreview, convert: officeConversionSupported };
  } catch {
    // Unsupported architecture or an omitted optional package: keep CPU previews available.
    return { native: false, convert: false };
  }
}

class OfficeSession {
  private readonly events: OfficeState['events'] = [];
  private readonly unsubscribe: () => void;
  private tail: Promise<unknown> = Promise.resolve();
  private closing?: Promise<void>;
  private pending = 0;
  private presenting = false;
  private readonly doc: EditorDocument;
  readonly owner: string;
  private readonly release: () => void;
  private readonly encode: MediaPluginDeps['encodePng'];

  constructor(doc: EditorDocument, owner: string, encode: MediaPluginDeps['encodePng'], release: () => void,
    onCleanupError: () => void) {
    this.doc = doc;
    this.owner = owner;
    this.encode = encode;
    this.release = release;
    this.unsubscribe = doc.onEvent(event => {
      if (event.kind === 'failure') {
        void this.close().catch(onCleanupError);
      } else if (event.kind === 'callback' && GEOMETRY_EVENTS.has(event.type) && event.payload.length <= 16_384) {
        if (this.events.length === 64) this.events.shift();
        this.events.push({ type: event.type, payload: event.payload });
      }
    });
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.unsubscribe();
      this.closing = this.doc.close().finally(this.release);
    }
    return this.closing;
  }

  // Keep each complete input batch, its cursor events and its resulting revision atomic.
  run(action: OfficeAction, signal: AbortSignal): Promise<OfficeReply> {
    if (this.closing) fail('OFFICE_SESSION_CLOSED');
    if (this.pending >= MAX_PENDING) fail('OFFICE_BUSY');
    this.pending += 1;
    const next = this.tail.then(async () => {
      signal.throwIfAborted();
      if (this.closing) fail('OFFICE_SESSION_CLOSED');
      return this.perform(action, signal);
    }).finally(() => {
      this.pending -= 1;
    });
    // The original promise reports the error to the caller. Later independent operations may proceed.
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  async state(info?: EditorInfo): Promise<OfficeState> {
    const { width, height, documentType, part, rectangles, parts } = info ?? await this.doc.getInfo();
    const selection = this.presenting ? '' : await this.doc.getSelection('text/plain;charset=utf-8');
    return {
      info: { width, height, documentType, part, rectangles, parts: [...parts] },
      revision: this.doc.revision,
      // Never advertise a prefix as the whole selection: replacing it would delete unseen text.
      selection: selection.length <= 256 * 1024 && new TextEncoder().encode(selection).byteLength <= 256 * 1024
        ? selection : '',
      events: this.events.splice(0),
    };
  }

  private async frame({ width, height, pixels, part, ended }: EditorPixels): Promise<OfficeFrame> {
    const png = await this.encode({ width, height, rgba: pixels });
    return {
      png: encodeOfficeBytes(png, MAX_DOCUMENT_BYTES), width, height,
      ...(part === undefined ? {} : { part }),
      ...(ended === undefined ? {} : { ended }),
    };
  }

  private async perform(action: OfficeAction, signal: AbortSignal): Promise<OfficeReply> {
    const doc = this.doc;
    if (this.presenting && !['presentation', 'frame', 'state'].includes(action.op)) fail('OFFICE_PLAYBACK_ACTIVE');
    switch (action.op) {
      case 'render':
        return this.frame(await doc.render(action.rect, action.pixelWidth, action.pixelHeight));
      case 'presentation':
        if (doc.initialInfo.documentType !== 'presentation') fail('OFFICE_NOT_PRESENTATION');
        await doc.presentation(action.control);
        this.presenting = action.control.action !== 'stop';
        return null;
      case 'frame':
        if (!this.presenting) fail('OFFICE_PLAYBACK_STOPPED');
        return this.frame(await doc.presentationFrame());
      case 'snapshot': {
        const { bytes, revision } = await doc.exportSnapshot();
        return { base64: encodeOfficeBytes(bytes, MAX_DOCUMENT_BYTES), revision };
      }
      case 'part':
        return this.state(await doc.setPart(action.part));
      case 'input':
        for (const event of action.events) {
          signal.throwIfAborted();
          await doc.input(editorInput(event));
        }
        break;
      case 'command':
        await doc.dispatch(action.command);
        break;
      case 'viewport':
        await doc.setViewport(action.viewport);
        break;
    }
    return this.state();
  }
}

export function registerOfficeDocument(ctx: Context, plugin: Pick<MediaPluginDeps, 'encodePng'>): void {
  const sessions = new Map<string, OfficeSession>();
  const log = ctx.logger('media.office');
  const onCleanupError = () => log.warn('Native Office session cleanup failed.');
  const lifetime = new AbortController();
  let opening = 0;
  ctx.on('host/window', (ref, state) => {
    if (state !== 'destroyed' && state !== 'page-load-started') return;
    if (ref.window !== ref.webview) return;
    for (const session of sessions.values()) {
      if (session.owner === ref.webview) void session.close().catch(onCleanupError);
    }
  });
  ctx.effect(() => async () => {
    lifetime.abort();
    await Promise.allSettled([...sessions.values()].map(session => session.close()));
  });

  ctx.commands.register<OfficeDocumentCommandArgs, OfficeReply>('office_document', async ({ request }, call) => {
    const caller = owner(call);
    validateOfficeRequest(request);
    if (request.op === 'capabilities') return capabilities();
    const signal = AbortSignal.any([lifetime.signal, call.signal]);
    try {
      signal.throwIfAborted();
      if ('sessionId' in request) {
        const session = sessions.get(request.sessionId);
        if (!session || session.owner !== caller) fail('OFFICE_SESSION_UNAVAILABLE');
        if (request.op === 'close') {
          await session.close();
          return null;
        }
        return await session.run(request, signal);
      }

      // Reserve before the first await, including during font discovery and conversion.
      if (sessions.size + opening >= MAX_PROCESSES) fail('OFFICE_BUSY');
      opening += 1;
      try {
        const bytes = decodeOfficeBytes(request.base64, MAX_DOCUMENT_BYTES);
        if (!bytes) throw new CommandError(AppError.validation('OFFICE_INVALID_REQUEST'));
        if (request.op === 'convert') return await convertOfficePdf({ ...OPTIONS, format: request.format, bytes, signal });
        const { openDocument } = await import('@deepseek-ai/libreoffice-kit/editor');
        // openDocument owns a separate native process and a private profile per document.
        const doc = await openDocument({
          bytes, format: request.format, writable: true, renderBackend: 'raster', options: OPTIONS, signal,
        });
        const sessionId = globalThis.crypto.randomUUID();
        const session = new OfficeSession(doc, caller, plugin.encodePng, () => sessions.delete(sessionId), onCleanupError);
        sessions.set(sessionId, session);
        try {
          const state = await session.state(doc.initialInfo);
          signal.throwIfAborted();
          return { ...state, sessionId };
        } catch (error) {
          await session.close();
          throw error;
        }
      } finally {
        opening -= 1;
      }
    } catch (error) {
      if (error instanceof CommandError) throw error;
      // Never forward native diagnostics containing temporary paths or document contents.
      fail(signal.aborted ? 'OFFICE_CANCELLED' : 'OFFICE_OPERATION_FAILED');
    }
  });
}

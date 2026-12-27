import { readFile } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import type { EditorDocument, EditorInfo, EditorPixels } from '@deepseek-ai/libreoffice-kit/editor';
import type {
  OfficeAction, OfficeFrame, OfficeOpened, OfficeSnapshot, OfficeState,
} from '../../../../contracts/office-document.ts';
import type { OfficeDocumentCommandArgs } from '../../../../contracts/ipc/generated/L18-media-docs.ts';
import type { CallContext } from '../../../kernel/api.ts';
import { AppError, CommandError } from '../../../platform/errors/api.ts';
import {
  encodeOfficeBytes, loadLibreOfficeKit, officeConversionSupported, resolveEnginePackage,
} from '../../../platform/native/office/libreoffice-runtime.ts';
import type { MediaPluginDeps } from './plugin-deps.ts';
import { officeOptions, OfficePreviewPool } from './office-document-pool.ts';
import { prepareOfficeSource } from './office-document-source.ts';
import { editorInput, MAX_DOCUMENT_BYTES, requiresWritable, validateOfficeRequest } from './office-document-request.ts';

const MAX_EDITORS = 5;
const MAX_CONVERSION_REQUESTS = 64;
const MAX_INLINE_CONVERSIONS = 5;
const MAX_PENDING = 32;
const GEOMETRY_EVENTS = new Set([0, 1, 2, 3, 4, 5, 6, 13, 14, 17]);
const CELL_FORMULA = 19;

type OfficeReply = OfficeOpened | OfficeState | OfficeFrame | OfficeSnapshot |
  { base64: string; pageCount: number } | { pdfstreamUrl: string; pageCount: number } |
  { native: boolean; convert: boolean } | null;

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
  private editingCell = false;
  private cellEdits = 0;
  private presenting = false;
  private readonly doc: EditorDocument;
  readonly owner: string;
  readonly controller: AbortController;
  private readonly release: () => void;
  private readonly encode: MediaPluginDeps['encodePng'];

  constructor(doc: EditorDocument, owner: string, controller: AbortController,
    encode: MediaPluginDeps['encodePng'], release: () => void, onCleanupError: () => void) {
    this.doc = doc;
    this.owner = owner;
    this.controller = controller;
    this.encode = encode;
    this.release = release;
    this.unsubscribe = doc.onEvent(event => {
      if (event.kind === 'failure') {
        void this.close().catch(onCleanupError);
      } else if (event.kind === 'callback' && event.type === CELL_FORMULA && this.editingCell) {
        // Calc may keep its document revision unchanged until Enter even though a snapshot
        // already includes the new cell text. Navigation also emits this event, so ignore it.
        this.cellEdits += 1;
      } else if (event.kind === 'callback' && GEOMETRY_EVENTS.has(event.type) && event.payload.length <= 16_384) {
        if (this.events.length === 64) this.events.shift();
        this.events.push({ type: event.type, payload: event.payload });
      }
    });
  }

  close(): Promise<void> {
    if (!this.closing) {
      // Reject new work immediately, but let accepted edits and snapshots finish in order.
      this.closing = this.tail.then(() => {
        this.unsubscribe();
        return this.doc.close();
      }).finally(this.release);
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
      const result = await this.perform(action, signal);
      signal.throwIfAborted();
      return result;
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
      revision: this.doc.revision + this.cellEdits,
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
    if (!doc.writable && requiresWritable(action)) fail('OFFICE_READ_ONLY');
    if (this.presenting && !['presentation', 'frame', 'state'].includes(action.op)) fail('OFFICE_PLAYBACK_ACTIVE');
    switch (action.op) {
      case 'render':
        return this.frame(await doc.render(action.rect, action.pixelWidth, action.pixelHeight));
      case 'presentation':
        if (doc.initialInfo.documentType !== 'presentation') fail('OFFICE_NOT_PRESENTATION');
        // A second native start tears down the live player before validating its new part.
        if (this.presenting && action.control.action === 'start') fail('OFFICE_PLAYBACK_ACTIVE');
        if (!this.presenting && action.control.action !== 'start') {
          if (action.control.action === 'stop') return null;
          fail('OFFICE_PLAYBACK_STOPPED');
        }
        await doc.presentation(action.control);
        this.presenting = action.control.action !== 'stop';
        return null;
      case 'frame':
        if (!this.presenting) fail('OFFICE_PLAYBACK_STOPPED');
        return this.frame(await doc.presentationFrame());
      case 'snapshot': {
        const { bytes, revision } = await doc.exportSnapshot();
        return { base64: encodeOfficeBytes(bytes, MAX_DOCUMENT_BYTES), revision: revision + this.cellEdits };
      }
      case 'part':
        return this.state(await doc.setPart(action.part));
      case 'input':
        for (const event of action.events) {
          signal.throwIfAborted();
          let input = editorInput(event);
          if (doc.initialInfo.documentType === 'text' && input.op === 'paste') {
            // Writer consumes a final LF as the clipboard terminator. Keep the user's
            // last paragraph break in the same paste (and undo) operation.
            const text = input.text.replace(/\r\n?/g, '\n');
            input = { ...input, text: text.endsWith('\n') ? text + '\n' : text };
          }
          this.editingCell = doc.initialInfo.documentType === 'spreadsheet' &&
            (event.op === 'composition' || event.op === 'paste' || (event.op === 'key' &&
              (event.character !== 0 || event.key === 1283 || event.key === 1286)));
          try { await doc.input(input); }
          finally { this.editingCell = false; }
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
  let pool: OfficePreviewPool | undefined;
  let options: ReturnType<typeof officeOptions> | undefined;
  let openingEditors = 0;
  let conversions = 0;
  let inlineConversions = 0;
  const sessions = new Map<string, OfficeSession>();
  const log = ctx.logger('media.office');
  const onCleanupError = () => log.warn('Native Office session cleanup failed.');
  const lifetime = new AbortController();
  const opening = new Map<AbortController, string>();
  ctx.on('host/window', (ref, state) => {
    if (state !== 'destroyed' && state !== 'page-load-started') return;
    if (ref.window !== ref.webview) return;
    for (const [controller, caller] of opening) {
      if (caller === ref.webview) controller.abort();
    }
    for (const session of sessions.values()) {
      if (session.owner !== ref.webview) continue;
      session.controller.abort();
      void session.close().catch(onCleanupError);
    }
  });
  ctx.effect(() => async () => {
    lifetime.abort();
    await Promise.allSettled([...sessions.values()].map(session => session.close()));
    await pool?.dispose();
  });

  ctx.commands.register<OfficeDocumentCommandArgs, OfficeReply>('office_document', async ({ request }, call) => {
    const caller = owner(call);
    validateOfficeRequest(request);
    if (request.op === 'capabilities') return capabilities();
    let signal = AbortSignal.any([lifetime.signal, call.signal]);
    try {
      signal.throwIfAborted();
      if ('sessionId' in request) {
        const session = sessions.get(request.sessionId);
        if (!session || session.owner !== caller) fail('OFFICE_SESSION_UNAVAILABLE');
        if (request.op === 'close') {
          await session.close();
          return null;
        }
        signal = AbortSignal.any([signal, session.controller.signal]);
        return await session.run(request, signal);
      }

      // Only the desktop may supply host file references or receive a PDF URL.
      if (!('base64' in request) && caller !== 'main') fail('OFFICE_UNAUTHORIZED');
      const background = 'priority' in request && request.priority === 'background';
      const inline = 'base64' in request;
      if (request.op === 'open') {
        if (sessions.size + openingEditors >= MAX_EDITORS) fail('OFFICE_BUSY');
        openingEditors++;
      } else {
        // Bound the metadata queue before stat(), reserving admission for foreground work.
        if (conversions >= MAX_CONVERSION_REQUESTS - Number(background)) fail('OFFICE_BUSY');
        if (inline && inlineConversions >= MAX_INLINE_CONVERSIONS) fail('OFFICE_BUSY');
        conversions++;
        if (inline) inlineConversions++;
      }
      const controller = new AbortController();
      signal = AbortSignal.any([signal, controller.signal]);
      opening.set(controller, caller);
      try {
        options ??= officeOptions(ctx.settings);
        const source = await prepareOfficeSource(ctx, request, options.maxInputBytes, signal);
        if (!(source instanceof Uint8Array)) {
          pool ??= new OfficePreviewPool(options);
          const { path, pageCount, size } = await pool.convert(source, background, signal);
          signal.throwIfAborted();
          if (!('base64' in request)) {
            return { pdfstreamUrl: 'pdfstream://localhost/' + encodeURIComponent(path), pageCount };
          }
          if (size > MAX_DOCUMENT_BYTES) fail('OFFICE_OPERATION_FAILED');
          const pdf = await readFile(path, { signal });
          return { base64: encodeOfficeBytes(pdf, MAX_DOCUMENT_BYTES), pageCount };
        }
        const { openDocument } = await import('@deepseek-ai/libreoffice-kit/editor');
        signal.throwIfAborted();
        // openDocument owns a separate native process and a private profile per document.
        const doc = await openDocument({
          bytes: source, format: request.format,
          writable: request.op === 'open' && 'base64' in request && !request.readOnly,
          renderBackend: 'raster', options, signal,
        });
        const sessionId = globalThis.crypto.randomUUID();
        const session = new OfficeSession(doc, caller, controller,
          plugin.encodePng, () => sessions.delete(sessionId), onCleanupError);
        try {
          const state = await session.state(doc.initialInfo);
          signal.throwIfAborted();
          sessions.set(sessionId, session);
          return { ...state, sessionId };
        } catch (error) {
          await session.close();
          throw error;
        }
      } finally {
        opening.delete(controller);
        if (request.op === 'open') openingEditors--;
        else {
          conversions--;
          if (inline) inlineConversions--;
        }
      }
    } catch (error) {
      if (error instanceof CommandError) throw error;
      // Never forward native diagnostics containing temporary paths or document contents.
      fail(signal.aborted ? 'OFFICE_CANCELLED' : 'OFFICE_OPERATION_FAILED');
    }
  });
}

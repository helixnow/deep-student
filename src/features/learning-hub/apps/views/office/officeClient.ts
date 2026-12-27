import { invoke } from '@tauri-apps/api/core';
import type {
  OfficeAction, OfficeFormat, OfficeFrame, OfficeInput, OfficeOpened, OfficePresentationControl,
  OfficeRect, OfficeRequest, OfficeSnapshot, OfficeState, OfficeStreamRequest, OfficeStreamResult, OfficeStreamSource,
} from '../../../../../../contracts/office-document';

export type * from '../../../../../../contracts/office-document';

function request<T>(value: OfficeRequest | OfficeStreamRequest): Promise<T> {
  return invoke<T>('office_document', { request: value });
}

export function officeCapabilities() {
  return request<{ native: boolean; convert: boolean }>({ op: 'capabilities' });
}

export function convertOffice(format: OfficeFormat, base64: string) {
  return request<{ base64: string; pageCount: number }>({ op: 'convert', format, base64 });
}

export async function convertOfficeSource(format: OfficeFormat, source: OfficeStreamSource) {
  const { pdfstreamUrl, pageCount } = await request<OfficeStreamResult>({
    op: 'convert', format, ...source, priority: 'foreground',
  });
  // The viewer uses convertFileSrc to map the same cached file to the current shell's Range endpoint.
  const prefix = 'pdfstream://localhost/';
  if (!pdfstreamUrl.startsWith(prefix) || pdfstreamUrl.length === prefix.length) {
    throw new Error('Invalid Office preview URL');
  }
  return { pdf: decodeURIComponent(pdfstreamUrl.slice(prefix.length)), pages: pageCount };
}

type Command = Extract<OfficeAction, { op: 'command' }>['command'];
type SlidePaint = { part: number; active: () => boolean };
type Listener = (state: OfficeState) => void;

/** Each open view owns its document. Multiple panes can display the same resource independently. */
export class OfficeClient {
  private readonly listeners = new Set<Listener>();
  private pending: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private partChange?: Promise<OfficeState>;
  private writes = 0;
  private savedRevision: number;
  private readonly id: string;
  private value: OfficeState;
  private inputSequence = 0;
  private appliedSequence = 0;

  private constructor({ sessionId, ...initial }: OfficeOpened) {
    this.id = sessionId;
    this.value = initial;
    this.savedRevision = initial.revision;
  }

  static async open(format: OfficeFormat, base64: string, readOnly = false) {
    const result = await request<OfficeOpened>({ op: 'open', format, base64, readOnly });
    if (!result?.sessionId || !result.info) throw new Error('Office editor unavailable');
    return new OfficeClient(result);
  }

  get state() { return this.value; }
  get dirty() { return this.writes > 0 || this.savedRevision !== this.value.revision; }
  get selectionVersion() { return this.appliedSequence; }
  markSaved(revision: number) { this.savedRevision = revision; }

  // A mouse-up can be queued behind a paint. Freeze the passage only after that input.
  selectionAfterInput() {
    const sequence = this.inputSequence;
    return this.pending.then(() => {
      if (this.closing) throw new DOMException('Office view closed', 'AbortError');
      if (sequence !== this.appliedSequence) throw new Error('Office selection unavailable');
      return { selection: this.value.selection, version: this.appliedSequence };
    });
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // A snapshot must follow every outstanding input, even on the WebSocket bridge.
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new DOMException('Office view closed', 'AbortError'));
    const result = this.pending.then(action);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  private call<T>(action: OfficeAction): Promise<T> {
    return request<T>({ ...action, sessionId: this.id });
  }

  private async update(action: OfficeAction, sequence?: number) {
    const result = await this.call<OfficeState>(action);
    // A queued click can move to an identical string. Only publish its version with its own reply.
    if (sequence !== undefined) this.appliedSequence = sequence;
    this.value = result;
    for (const listener of this.listeners) listener(result);
    return result;
  }

  private interact(action: OfficeAction, modifies: boolean) {
    const sequence = ++this.inputSequence;
    if (modifies) this.writes++;
    return this.enqueue(() => this.update(action, sequence)).finally(() => {
      if (modifies) this.writes--;
    });
  }

  input(events: OfficeInput[]) {
    return this.interact({ op: 'input', events }, events.some(event => event.op !== 'mouse'));
  }

  command(command: Command) {
    return this.interact({ op: 'command', command }, command !== 'SelectAll');
  }

  setPart(part: number) {
    const change = this.interact({ op: 'part', part }, false).finally(() => {
      if (this.partChange === change) this.partChange = undefined;
    });
    this.partChange = change;
    return change;
  }

  replaceSelection(version: number, original: string, replacement: string): Promise<boolean> {
    this.writes++;
    return this.enqueue(async () => {
      if (version !== this.inputSequence || !original.trim()) return false;
      const state = await this.update({ op: 'state' });
      if (version !== this.inputSequence || state.selection !== original) return false;
      await this.update({ op: 'input', events: [{ op: 'paste', text: replacement }] }, ++this.inputSequence);
      return true;
    }).finally(() => { this.writes--; });
  }

  private ownsSlide(slide: SlidePaint) {
    return !this.closing && slide.active() && this.value.info.part === slide.part;
  }

  // Wait outside the serial queue. Navigation can be behind a paint, or
  // arrive after its reply while the browser is decoding the image.
  async isSlideCurrent(slide: SlidePaint) {
    while (this.partChange) await this.partChange.catch(() => undefined);
    return this.ownsSlide(slide);
  }

  // Only the document viewport follows the selected slide. A menu preview
  // may intentionally render another part on this same serial queue.
  private async paintSlide<T>(slide: SlidePaint, send: () => Promise<T>): Promise<T | null> {
    for (;;) {
      const attempt = await this.enqueue(async () => {
        if (this.partChange) return { retry: true };
        return { value: this.ownsSlide(slide) ? await send() : null };
      }).catch((error: unknown) => ({ error }));

      if (!await this.isSlideCurrent(slide)) return null;
      if ('error' in attempt) throw attempt.error;
      if (!('retry' in attempt)) return attempt.value;
    }
  }

  viewport(viewport: OfficeRect & {pixelSize: number; twipSize: number}, slide?: SlidePaint) {
    const send = () => this.update({ op: 'viewport', viewport });
    return slide ? this.paintSlide(slide, send) : this.enqueue(send);
  }

  render(rect: OfficeRect & {part?: number}, pixelWidth: number, pixelHeight: number, slide?: SlidePaint) {
    const send = () => {
      if (this.closing) throw new DOMException('Office view closed', 'AbortError');
      return this.call<OfficeFrame>({ op: 'render', rect, pixelWidth, pixelHeight });
    };
    return slide ? this.paintSlide(slide, send) : this.enqueue(send);
  }

  snapshot() { return this.enqueue(() => this.call<OfficeSnapshot>({ op: 'snapshot' })); }

  presentation(control: OfficePresentationControl) {
    return this.enqueue(() => this.call<void>({ op: 'presentation', control }));
  }

  frame() { return this.enqueue(() => this.call<OfficeFrame>({ op: 'frame' })); }

  close() {
    this.listeners.clear();
    this.closing ??= this.pending.then(() => this.call<void>({ op: 'close' }));
    return this.closing;
  }
}

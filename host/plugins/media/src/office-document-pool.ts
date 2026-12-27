import type { Converter, ConverterFactory } from '@deepseek-ai/libreoffice-kit';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loadLibreOfficeKit, resolveEnginePackage } from '../../../platform/native/office/libreoffice-runtime.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { OfficeConversionInput, OfficeSnapshotFile } from './office-document-source.ts';

const MiB = 1024 * 1024;

export function officeOptions(settings: Pick<SettingsStore, 'get'>) {
  const limit = (key: string, ceiling: number) => {
    const value = Number(settings.get(key) ?? ceiling);
    if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) throw new Error('Invalid Office limit.');
    return value;
  };
  return {
    timeoutMs: 120_000,
    maxImageResolution: 192,
    maxInputBytes: limit('office.maxInputBytes', 256 * MiB),
    maxOutputBytes: limit('office.maxOutputBytes', 512 * MiB),
    resolveEnginePackage,
  };
}

interface Preview {
  directory: string;
  path: string;
  size: number;
  pageCount: number;
}

class Conversion {
  readonly controller = new AbortController();
  result!: Promise<Preview>;
  waiters = 0;
  background: boolean;
  target?: Conversion;

  constructor(background: boolean) {
    this.background = background;
  }
}

const discard = (file: { directory: string }) => rm(file.directory, { recursive: true, force: true });

export class OfficePreviewPool {
  private readonly maxConcurrentConversions = 2;
  private readonly maxBackgroundConversions = 1;
  private readonly generation = globalThis.crypto.randomUUID();
  private readonly waiting = new Map<Conversion, () => void>();
  private readonly active = new Set<Conversion>();
  private readonly idle: Converter[] = [];
  private readonly aliases = new Map<string, Conversion>();
  private readonly byContent = new Map<string, Conversion>();
  private readonly jobs = new Set<Conversion>();
  private readonly cache = new Map<string, Preview>();
  private readonly oversized: Preview[] = [];
  private cachedBytes = 0;
  private factory?: Promise<ConverterFactory>;
  private closed = false;
  readonly options: ReturnType<typeof officeOptions>;
  private readonly limits: { entries: number; bytes: number; aliases: number };

  constructor(options: ReturnType<typeof officeOptions>, limits = { entries: 8, bytes: 128 * MiB, aliases: 64 }) {
    this.options = options;
    this.limits = limits;
  }

  async dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const job of this.jobs) job.controller.abort();
    await Promise.allSettled(Array.from(this.jobs, job => job.result));
    try { await (await this.factory)?.dispose(); }
    finally {
      await Promise.all([...this.cache.values(), ...this.oversized].map(discard));
      this.cache.clear();
      this.oversized.length = this.idle.length = 0;
    }
  }

  async convert(input: OfficeConversionInput, background: boolean, signal: AbortSignal): Promise<Preview> {
    signal.throwIfAborted();
    if (this.closed) throw new Error('Office converter stopped.');
    const { alias } = input;
    if (alias) {
      const pending = this.aliases.get(alias);
      if (pending && !pending.controller.signal.aborted) return this.wait(pending, background, signal);
    }
    const job = new Conversion(background);
    this.jobs.add(job);
    if (alias) {
      this.aliases.set(alias, job);
      if (this.aliases.size > this.limits.aliases) this.aliases.delete(this.aliases.keys().next().value!);
    }
    job.result = this.run(job, input).finally(() => {
      this.jobs.delete(job);
      if (alias && this.aliases.get(alias) === job) this.aliases.delete(alias);
    });
    return this.wait(job, background, signal);
  }

  private async wait(job: Conversion, background: boolean, signal: AbortSignal) {
    if (!background && job.background) {
      // Promote a queued job or release its running background quota immediately.
      job.background = false;
      if (job.target) job.target.background = false;
      this.drain();
    }
    job.waiters++;
    let abort!: () => void;
    try {
      return await Promise.race([
        job.result,
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } finally {
      signal.removeEventListener('abort', abort);
      job.waiters--;
      if (!job.waiters && signal.aborted) job.controller.abort();
    }
  }

  private reserve(job: Conversion): Promise<void> {
    const { signal } = job.controller;
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.waiting.delete(job);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.waiting.set(job, () => {
        signal.removeEventListener('abort', abort);
        this.active.add(job);
        this.waiting.delete(job);
        resolve();
      });
      this.drain();
    });
  }

  private drain() {
    while (!this.closed && this.waiting.size && this.active.size < this.maxConcurrentConversions) {
      const foreground = [...this.waiting.keys()].find(job => !job.background);
      if (!foreground && [...this.active].filter(job => job.background).length >= this.maxBackgroundConversions) break;
      const next = foreground ?? this.waiting.keys().next().value!;
      this.waiting.get(next)!();
    }
  }

  private async run(job: Conversion, input: OfficeConversionInput): Promise<Preview> {
    await this.reserve(job);
    const { signal } = job.controller;
    let file: OfficeSnapshotFile | undefined;
    let key: string | undefined;
    try {
      signal.throwIfAborted();
      file = await input.prepare(signal);
      signal.throwIfAborted();
      key = this.generation + ':' + file.key;
      const pending = this.byContent.get(key);
      if (pending && !pending.controller.signal.aborted) {
        job.target = pending;
        const duplicate = file;
        file = undefined;
        const [shared] = await Promise.all([
          this.wait(pending, job.background, signal),
          discard(duplicate).then(() => {
            this.active.delete(job);
            this.drain();
          }),
        ]);
        return shared;
      }
      this.byContent.set(key, job);
      const hit = this.cache.get(key);
      if (hit) {
        const info = await lstat(hit.path).catch(() => undefined);
        signal.throwIfAborted();
        if (this.cache.get(key) === hit) {
          this.cache.delete(key);
          if (info?.isFile() && info.size === hit.size) {
            this.cache.set(key, hit);
            return hit;
          }
          this.cachedBytes -= hit.size;
          await discard(hit);
        }
      }
      const preview = await this.render(file, signal);
      await this.retain(key, preview, signal);
      file = undefined;
      return preview;
    } finally {
      if (key && this.byContent.get(key) === job) this.byContent.delete(key);
      this.active.delete(job);
      this.drain();
      if (file) await discard(file);
    }
  }

  private async render(file: OfficeSnapshotFile, signal: AbortSignal): Promise<Preview> {
    signal.throwIfAborted();
    this.factory ??= loadLibreOfficeKit().then(kit => kit.createConverterFactory(this.options))
      .catch(error => { this.factory = undefined; throw error; });
    const converter = this.idle.pop() ?? await (await this.factory).create();
    const path = join(file.directory, 'preview.pdf');
    try {
      signal.throwIfAborted();
      const { pageCount } = await converter.render({ inputPath: file.inputPath, outputPath: path }, signal);
      signal.throwIfAborted();
      if (!pageCount || !Number.isSafeInteger(pageCount) || pageCount < 1) throw new Error('Missing PDF pages.');
      await rm(file.inputPath);
      const output = await lstat(path);
      if (!output.isFile() || !output.size || output.size > this.options.maxOutputBytes) {
        throw new Error('Invalid PDF size.');
      }
      return { directory: file.directory, path, pageCount, size: output.size };
    } finally {
      // The factory owns all converters until provider shutdown, including after failed requests.
      this.idle.push(converter);
    }
  }

  private async retain(key: string, preview: Preview, signal: AbortSignal) {
    signal.throwIfAborted();
    const { size } = preview;
    if (size > this.limits.bytes) {
      // Larger PDFs still need a readable URL. Keep one transient file per slot, outside the reusable cache.
      while (this.oversized.length >= this.maxConcurrentConversions) await discard(this.oversized.shift()!);
      signal.throwIfAborted();
      this.oversized.push(preview);
      return;
    }
    while (this.cache.size >= this.limits.entries || this.cachedBytes + size > this.limits.bytes) {
      signal.throwIfAborted();
      const [oldKey, oldest] = this.cache.entries().next().value!;
      this.cache.delete(oldKey);
      this.cachedBytes -= oldest.size;
      await discard(oldest);
    }
    signal.throwIfAborted();
    this.cache.set(key, preview);
    this.cachedBytes += size;
  }
}

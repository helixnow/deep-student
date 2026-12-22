/** A rendered sample belongs to the exact live tool receipt. JSON, IPC, history,
 * clones and external tool results have no ability to recreate that association. */
interface GeneratedOfficeSample {
  mime: 'image/png' | 'image/jpeg';
  bytes: Uint8Array;
}
const samples = new WeakMap<object, GeneratedOfficeSample>();

export function attachGeneratedOfficeSample(report: object, sample: GeneratedOfficeSample): void {
  samples.set(report, sample);
}

export function takeGeneratedOfficeSample(report: unknown): GeneratedOfficeSample | undefined {
  if (!report || typeof report !== 'object') return;
  const sample = samples.get(report);
  samples.delete(report);
  return sample;
}

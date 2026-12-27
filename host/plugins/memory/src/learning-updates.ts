import type { MasteryProfileSink, MasteryWeakPointEvidence } from '../../review/api.ts';
import type { LearningSignal, MemoryProvider } from './provider-types.ts';

interface MasterySinkTarget {
  upsertWeakPointFromMastery(concept: string, evidence: MasteryWeakPointEvidence): void;
  removeWeakPointFromMastery(concept: string): void;
}

/** Automatic updates share the live privacy setting. Manual edits remain available. */
export function createLearningUpdates(
  provider: Pick<MemoryProvider, 'isPrivacyMode' | 'ingestSignal'>,
  target: MasterySinkTarget,
  notify: (kind: LearningSignal['kind']) => void,
) {
  // Capture the original method before the plugin publishes the guarded entry point.
  const ingest = provider.ingestSignal.bind(provider);
  function apply(update: () => void): void {
    if (!provider.isPrivacyMode()) update();
  }

  // Review owns the committed ledger. Profile writes use memory's own VFS connection.
  const masteryProfileSink: MasteryProfileSink = {
    upsertWeakPointFromMastery(_conn, concept, evidence) {
      apply(() => target.upsertWeakPointFromMastery(concept, evidence));
    },
    removeWeakPointFromMastery(_conn, concept) {
      apply(() => target.removeWeakPointFromMastery(concept));
    },
  };
  return {
    masteryProfileSink,
    ingestSignal(signal: LearningSignal) {
      apply(() => {
        ingest(signal);
        notify(signal.kind);
      });
    },
  };
}

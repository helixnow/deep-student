import { describe, expect, it } from 'vitest';
import { reconcileMarkersWithOriginal } from '../reconcileAnnotatedMarkers';
import type { StreamingMarker } from '../streamingMarkerParser';

describe('reconcileAnnotatedMarkers <=16 anchor guardrail & seam deduplication', () => {
  it('blocks a 16-char degraded fallback anchor when its match occurs past SHORT_ANCHOR_MAX_ORIG_OFFSET', () => {
    const repeatedHead = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau. ';
    const filler = `${repeatedHead}${repeatedHead}${repeatedHead}`; // > 250 chars
    const originalText = `${filler}studentsspendstoomuch time on their mobile phones every single day.`;
    // Anchor longer than 16 chars whose full text does NOT match verbatim,
    // forcing fallback to anchor.slice(0, 16) = "studentsspendsto" (length === 16)
    const markers: StreamingMarker[] = [
      {
        type: 'text',
        content: 'studentsspendsto (model paraphrased tail that diverges from original text here)',
        isComplete: true,
      },
    ];

    const reconciled = reconcileMarkersWithOriginal(markers, originalText);
    const combined = reconciled.map((m) => m.content).join('');
    // Because matchedLen === 16 and origPos > 200, prefix restoration must NOT prepend the 250+ char filler
    expect(combined.startsWith('Alpha beta gamma')).toBe(false);
  });

  it('blocks an ambiguous 16-char degraded fallback anchor that appears multiple times in originalText', () => {
    const originalText =
      'Intro sentence. manyStudentsSpend time reading. Later manyStudentsSpend time gaming.';
    // First 16 normalized chars "manystudentsspen" appear TWICE; full anchor diverges after char 16
    const markers: StreamingMarker[] = [
      {
        type: 'text',
        content: 'manyStudentsSpend completely diverged continuation text here.',
        isComplete: true,
      },
    ];

    const reconciled = reconcileMarkersWithOriginal(markers, originalText);
    const combined = reconciled.map((m) => m.content).join('');
    expect(combined.startsWith('Intro sentence.')).toBe(false);
  });

  it('deduplicates overlapping punctuation and extra spaces at the seam when restoring missing prefix', () => {
    const originalText = 'Nowadays, many students, spends too much time on phones.';
    const markers: StreamingMarker[] = [
      {
        type: 'text',
        content: ',  spends too much time on phones.',
        isComplete: true,
      },
    ];

    const reconciled = reconcileMarkersWithOriginal(markers, originalText);
    expect(reconciled[0]?.type).toBe('text');
    expect(reconciled[0]?.content).toBe('Nowadays, many students, spends too much time on phones.');
  });

  it('deduplicates extra leading spaces when missingPrefix already ends with whitespace', () => {
    const originalText = 'Nowadays many students spends too much time on phones.';
    const markers: StreamingMarker[] = [
      {
        type: 'text',
        content: '   spends too much time on phones.',
        isComplete: true,
      },
    ];

    const reconciled = reconcileMarkersWithOriginal(markers, originalText);
    expect(reconciled[0]?.content).toBe('Nowadays many students spends too much time on phones.');
  });

  it('deduplicates overlapping Chinese punctuation at the restored prefix seam', () => {
    const originalText = '在当今社会，越来越多的学生花费大量时间使用手机。';
    const markers: StreamingMarker[] = [
      {
        type: 'text',
        content: '， 越来越多的学生花费大量时间使用手机。',
        isComplete: true,
      },
    ];

    const reconciled = reconcileMarkersWithOriginal(markers, originalText);
    expect(reconciled[0]?.content).toBe(originalText);
  });
});

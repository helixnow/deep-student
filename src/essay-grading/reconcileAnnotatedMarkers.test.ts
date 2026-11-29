import { describe, expect, it } from 'vitest';
import { parseStreamingContent } from './streamingMarkerParser';
import { reconcileMarkersWithOriginal } from './reconcileAnnotatedMarkers';

describe('reconcileAnnotatedMarkers & streamingMarkerParser prefix preservation', () => {
  it('restores missing leading prefix before first <err> marker', () => {
    const originalText = 'Nowadays many students spends too much time on phones.';
    const modelOutput =
      '<err type="grammar" explain="主谓一致：复数主语用原形 spend">spends</err> too much time on phones.';

    const parsed = parseStreamingContent(modelOutput, true);
    const reconciled = reconcileMarkersWithOriginal(parsed.markers, originalText);

    expect(reconciled[0]).toMatchObject({
      type: 'text',
      content: 'Nowadays many students ',
      isComplete: true,
    });
    expect(reconciled[1]).toMatchObject({
      type: 'err',
      content: 'spends',
    });
    const combined = reconciled
      .map((m) => (m.type === 'replace' ? (m.oldText ?? '') : m.content))
      .join('');
    expect(combined).toBe(originalText);
  });

  it('restores missing leading prefix before first <replace> marker', () => {
    const originalText = 'Nowadays many students spends too much time on phones.';
    const modelOutput =
      '<replace old="spends" new="spend" reason="主谓一致"/> too much time on phones.';

    const parsed = parseStreamingContent(modelOutput, true);
    const reconciled = reconcileMarkersWithOriginal(parsed.markers, originalText);

    expect(reconciled[0]).toMatchObject({
      type: 'text',
      content: 'Nowadays many students ',
      isComplete: true,
    });
    expect(reconciled[1]).toMatchObject({
      type: 'replace',
      oldText: 'spends',
      newText: 'spend',
    });
  });

  it('does not duplicate leading prefix when model already included it', () => {
    const originalText = 'Nowadays many students spends too much time on phones.';
    const modelOutput =
      'Nowadays many students <replace old="spends" new="spend" reason="主谓一致"/> too much time on phones.';

    const parsed = parseStreamingContent(modelOutput, true);
    const reconciled = reconcileMarkersWithOriginal(parsed.markers, originalText);

    const textPrefix = reconciled
      .filter((m) => m.type === 'text')
      .map((m) => m.content)
      .join('');
    expect(textPrefix.match(/Nowadays many students/g)?.length).toBe(1);
  });

  it('does not let an unclosed <replace tag swallow subsequent text up to a later />', () => {
    const input =
      'Nowadays many students <replace old="bad" and later <replace old="spends" new="spend" reason="grammar"/> too much time.';
    const parsed = parseStreamingContent(input, true);

    const replaceMarkers = parsed.markers.filter((m) => m.type === 'replace');
    expect(replaceMarkers).toHaveLength(1);
    expect(replaceMarkers[0]).toMatchObject({
      oldText: 'spends',
      newText: 'spend',
    });
    const plainText = parsed.markers
      .filter((m) => m.type === 'text')
      .map((m) => m.content)
      .join('');
    expect(plainText).toContain('Nowadays many students');
  });
});

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RENDERER_CAPABILITIES,
  parseRendererCapabilities,
} from '../rendererCapabilities';

describe('renderer capabilities settings', () => {
  it('keeps general chart/graph defaults and accepts only boolean overrides', () => {
    expect(DEFAULT_RENDERER_CAPABILITIES).toMatchObject({
      chemicalStructures: false,
      charts: true,
      graphviz: true,
    });
    expect(parseRendererCapabilities('{"charts":false,"chemicalStructures":true,"music":"yes"}')).toMatchObject({
      chemicalStructures: true,
      charts: false,
      graphviz: true,
      music: false,
    });
  });

  it('falls back safely for malformed persisted values', () => {
    expect(parseRendererCapabilities('{not json}')).toEqual(DEFAULT_RENDERER_CAPABILITIES);
  });
});

import { describe, expect, it } from 'vitest';
import type {
  PlannedRetrievalRoute,
  RetrievalHit,
  UnifiedRetrievalResponse,
} from '../api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import {
  availableCapability,
  fuseRouteResults,
  fuseRouteResultsPooled,
  identityKey,
  unavailableCapability,
} from '../src/retrieval-planner.ts';
import { VfsFullSearchService } from '../src/search-service.ts';

function makeRoute(
  routeId: string,
  kind: PlannedRetrievalRoute['kind'],
  weight = 1,
): PlannedRetrievalRoute {
  return {
    routeId,
    kind,
    profileId: kind === 'full_text' ? null : routeId,
    modelConfigId: kind === 'full_text' ? null : `model-${routeId}`,
    expectedModelFingerprint: kind === 'full_text' ? undefined : `fp-${routeId}`,
    dimension: kind === 'full_text' ? null : 1024,
    modality: 'text',
    weight,
    fetchLimit: 30,
  };
}

function makeHit(
  resourceId: string,
  chunkIndex: number,
  pageIndex: number | null,
  rawScore: number,
  embeddingId = `${resourceId}-${chunkIndex}-${pageIndex === null ? 'null' : pageIndex}`,
): RetrievalHit {
  return {
    identity: { resourceId, chunkIndex, pageIndex },
    embeddingId,
    text: `content-${resourceId}-${chunkIndex}`,
    title: `Title ${resourceId}`,
    resourceType: 'note',
    sourceId: `note_${resourceId}`,
    folderId: null,
    blobHash: null,
    imageUrl: null,
    rawScore,
    metadata: null,
  };
}

describe('RAG recall deduplication and descending score ordering', () => {
  it('normalizes null and undefined pageIndex identically in identityKey', () => {
    const withNull = { resourceId: 'res_1', chunkIndex: 0, pageIndex: null };
    const withUndefined = {
      resourceId: 'res_1',
      chunkIndex: 0,
      pageIndex: undefined as unknown as null,
    };
    expect(identityKey(withNull)).toBe(identityKey(withUndefined));
  });

  it('deduplicates identical chunk returned by FTS (pageIndex=0) and vector (pageIndex=null)', () => {
    const ftsHit = makeHit('res_note_1', 0, 0, 4.2, 'emb_note_1_c0');
    const vectorHit = makeHit('res_note_1', 0, null, 0.89, 'emb_note_1_c0');

    const fused = fuseRouteResults(
      [
        { route: makeRoute('fts', 'full_text'), hits: [ftsHit], elapsedMs: 1 },
        { route: makeRoute('te', 'text_embedding'), hits: [vectorHit], elapsedMs: 2 },
      ],
      10,
    );

    expect(fused.hits).toHaveLength(1);
    expect(fused.hits[0]!.provenance).toHaveLength(2);
    expect(fused.hits[0]!.hit.identity.resourceId).toBe('res_note_1');
  });

  it('deduplicates same (resourceId, chunkIndex) when FTS uses unit: row and vector uses Lance row', () => {
    const ftsUnitHit = makeHit('res_mm_1', 0, 0, 3.1, 'unit:unit_mm_1');
    const vectorHit = makeHit('res_mm_1', 0, null, 0.85, 'lance_row_mm_1');

    const fused = fuseRouteResults(
      [
        { route: makeRoute('fts', 'full_text'), hits: [ftsUnitHit], elapsedMs: 1 },
        { route: makeRoute('te', 'text_embedding'), hits: [vectorHit], elapsedMs: 2 },
      ],
      10,
    );

    expect(fused.hits).toHaveLength(1);
    expect(fused.hits[0]!.provenance).toHaveLength(2);
  });

  it('deduplicates same embeddingId across primary unit (pageIndex=0) and paged vector row (pageIndex=2)', () => {
    const ftsHit = makeHit('res_pdf_1', 3, 0, 2.8, 'lance_pdf_chunk_3');
    const vectorHit = makeHit('res_pdf_1', 3, 2, 0.92, 'lance_pdf_chunk_3');

    const fused = fuseRouteResults(
      [
        { route: makeRoute('fts', 'full_text'), hits: [ftsHit], elapsedMs: 1 },
        { route: makeRoute('te', 'text_embedding'), hits: [vectorHit], elapsedMs: 2 },
      ],
      10,
    );

    expect(fused.hits).toHaveLength(1);
    expect(fused.hits[0]!.provenance).toHaveLength(2);
    expect(fused.hits[0]!.hit.identity.pageIndex).toBe(2);
  });

  it('deduplicates a 3rd route hit with different embeddingId after route 2 upgraded pageIndex via richer()', () => {
    const ftsHit = {
      ...makeHit('res_pdf_3route', 4, 0, 2.5, 'emb_shared_1'),
      text: 'short',
    };
    const vectorHit = {
      ...makeHit('res_pdf_3route', 4, 5, 0.91, 'emb_shared_1'),
      text: 'much richer text from paged vector chunk on page 5',
    };
    const multimodalHit = {
      ...makeHit('res_pdf_3route', 4, 5, 0.88, 'emb_mm_distinct_2'),
      text: 'multimodal chunk on page 5',
    };

    const fused = fuseRouteResults(
      [
        { route: makeRoute('fts', 'full_text'), hits: [ftsHit], elapsedMs: 1 },
        { route: makeRoute('te', 'text_embedding'), hits: [vectorHit], elapsedMs: 2 },
        { route: makeRoute('mm', 'multimodal_text'), hits: [multimodalHit], elapsedMs: 3 },
      ],
      10,
    );

    expect(fused.hits).toHaveLength(1);
    expect(fused.hits[0]!.provenance).toHaveLength(3);
    expect(fused.hits[0]!.hit.identity.pageIndex).toBe(5);
  });

  it('keeps distinct pages and distinct chunks of the same resource separate', () => {
    const fused = fuseRouteResults(
      [
        {
          route: makeRoute('te', 'text_embedding'),
          hits: [
            makeHit('res_pdf', 0, 0, 0.9),
            makeHit('res_pdf', 1, 0, 0.8),
            makeHit('res_pdf', 0, 1, 0.7),
          ],
          elapsedMs: 1,
        },
      ],
      10,
    );

    expect(fused.hits).toHaveLength(3);
  });

  it('selects the requested edition before truncation and keeps both routes and raw ranks', async () => {
    const query = '2026年12月课程材料终稿';
    const old = { ...makeHit('old', 0, null, .9), title: '课程材料 2025年旧版' };
    const other = makeHit('other', 0, null, .95);
    const current = { ...makeHit('current', 0, null, .92), title: '课程材料 终稿', text: '2026-12-01 课程材料' };
    const routes = ['full_text', 'text_embedding'].map(kind => ({
      route: makeRoute(kind, kind as PlannedRetrievalRoute['kind']), hits: [old, other, current], elapsedMs: 1,
    }));
    expect(fuseRouteResults(routes, 1).hits[0]!.hit).toEqual(old);
    const best = fuseRouteResults(routes, 1, query).hits[0]!;
    expect(best.hit).toEqual(current);
    expect(best.provenance.map(row => row.rawRank)).toEqual([3, 3]);
    expect(best.rrfScore).toBeCloseTo(2 / 63);
    expect(best.normalizedScore).toBeCloseTo(61 / 63);
    const response = { result: fuseRouteResults(routes, 3, query) } as UnifiedRetrievalResponse;
    const service = new VfsFullSearchService({
      db: {} as SqlExecutor,
      backend: { search: async () => response, searchMultimodal: async () => response },
      rerank: { rerank: async (_, rows) => [...rows].reverse().map((row, i) => ({ ...row, score: 1 - i / 4 })) },
    });
    for (const rerank of [false, true]) {
      const rows = await service.searchCrossDimension(query, { query, modality: 'text', topK: 3 }, true, rerank);
      expect(rows.map(row => row.resourceId)).toEqual(['current', 'other', 'old']);
      expect(rows[0]!.score).toBeGreaterThan(rows[1]!.score);
      expect(rows[1]!.score).toBeGreaterThan(rows[2]!.score);
    }
  });

  it('re-sorts crossDimensionSearch results strictly descending after weak-vector attenuation', async () => {
    // Hit A: pure-vector rank #1 in RRF (higher rrfScore), but weak cosine similarity 0.60 -> attenuated heavily
    // Hit B: FTS rank #2 in RRF (slightly lower rrfScore), has lexical match -> NOT attenuated
    // Hit C: pure-vector rank #3 in RRF with cosine similarity 0.72 -> moderately attenuated
    const fused = fuseRouteResultsPooled([
      {
        route: makeRoute('te', 'text_embedding', 1.2),
        hits: [
          makeHit('weak_vec_first', 0, null, 0.60),
          makeHit('mid_vec_third', 0, null, 0.72),
        ],
        elapsedMs: 1,
      },
      {
        route: makeRoute('fts', 'full_text', 1.0),
        hits: [
          makeHit('strong_fts_second', 0, null, 5.0),
        ],
        elapsedMs: 1,
      },
    ]);

    // Sanity check: before attenuation, weak_vec_first had higher rrfScore than strong_fts_second
    expect(fused.hits[0]!.hit.identity.resourceId).toBe('weak_vec_first');

    const response: UnifiedRetrievalResponse = {
      plan: { queryModality: 'text', topK: 10, routes: [], imageFallbackChain: [] },
      result: fused,
      capabilitySnapshot: {
        textEmbedding: availableCapability(),
        multimodalEmbedding: unavailableCapability(),
        textModel: availableCapability(),
        multimodalModel: unavailableCapability(),
        ocr: unavailableCapability(),
      },
      queryDerivations: [],
    };

    const service = new VfsFullSearchService({
      db: {} as SqlExecutor,
      backend: {
        search: async () => response,
        searchMultimodal: async () => response,
      },
    });

    const results = await service.crossDimensionSearch('test query', {
      query: 'test query',
      modality: 'text',
      topK: 10,
    });

    expect(results).toHaveLength(3);
    // Strict descending score order
    for (let i = 1; i < results.length; i += 1) {
      expect(results[i - 1]!.score).toBeGreaterThanOrEqual(results[i]!.score);
    }
    // FTS-backed hit must outrank attenuated weak-vector hit
    expect(results[0]!.resourceId).toBe('strong_fts_second');
    expect(results[1]!.resourceId).toBe('mid_vec_third');
    expect(results[2]!.resourceId).toBe('weak_vec_first');
  });
});

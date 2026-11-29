import { describe, expect, it, vi } from 'vitest';
import type { SkillImportZipResult, SkillMarketVerifyResult } from '../api.ts';
import {
  SkillMarketClient, skillMarketVersionOutdated, type SkillMarketTransport,
} from '../src/skill-market.ts';
import {
  isRefetchableKind, isValidSkillId, parseStoredProvenance, refetchPackageBytes,
  resolveSkillMarketIdentity, SkillUpdates, type StoredProvenance, type UpdatePackages,
} from '../src/skill-updates.ts';
import { scanSkillZipBytes } from '../src/skill-package.ts';
import { buildZip, readZipEntries } from '../src/zip.ts';
import { memorySettings } from './platform-stubs.ts';

describe('skill_updates.rs', () => {
  it('provenance_json_roundtrip_matches_installer_shape', () => {
    const raw = `{
      "sourceKind": "url",
      "sourceDetail": "https://example.com/pkg.zip",
      "packageSha256": "abc",
      "riskLevel": "low",
      "installedAt": "2026-07-18T00:00:00Z",
      "sessionId": "sess_x"
    }`;
    const parsed = parseStoredProvenance(raw);
    expect(parsed.sourceKind).toBe('url');
    expect(parsed.sourceDetail).toBe('https://example.com/pkg.zip');
    expect(parsed.packageSha256).toBe('abc');
  });

  it('skill_id_validation_rejects_path_like_ids', () => {
    expect(isValidSkillId('pdf-tools')).toBe(true);
    expect(isValidSkillId('skill_1')).toBe(true);
    expect(isValidSkillId('')).toBe(false);
    expect(isValidSkillId('../evil')).toBe(false);
    expect(isValidSkillId('a/b')).toBe(false);
  });

  it('skill_market_provenance_identity_prefers_explicit_fields', () => {
    const provenance = {
      sourceKind: 'skill_market',
      sourceDetail: 'skill_market:old-slug@0.9.0',
      packageSha256: 'abc',
      riskLevel: 'low',
      installedAt: '',
      sessionId: '',
      marketSlug: 'sonoscli',
      marketVersion: '1.0.0',
    };
    const [slug, version] = resolveSkillMarketIdentity(provenance);
    expect(slug).toBe('sonoscli');
    expect(version).toBe('1.0.0');
  });

  it('skill_market_is_refetchable_kind', () => {
    expect(isRefetchableKind('skill_market')).toBe(true);
    expect(isRefetchableKind('url')).toBe(true);
    expect(isRefetchableKind('runtime_path')).toBe(false);
  });

  it('skill_market_provenance_json_roundtrip_keeps_version_fields', () => {
    const raw = `{
      "sourceKind": "skill_market",
      "sourceDetail": "skill_market:sonoscli@1.0.0",
      "packageSha256": "abc",
      "riskLevel": "low",
      "installedAt": "2026-07-18T00:00:00Z",
      "sessionId": "skills_management",
      "marketSlug": "sonoscli",
      "marketVersion": "1.0.0"
    }`;
    const parsed = parseStoredProvenance(raw);
    expect(parsed.sourceKind).toBe('skill_market');
    expect(parsed.marketSlug).toBe('sonoscli');
    expect(parsed.marketVersion).toBe('1.0.0');
    expect(skillMarketVersionOutdated(parsed.marketVersion ?? '', '1.1.0')).toBe(true);
  });

  it('tap_refetch_repacks_through_worker_and_returns_canonical_bytes', async () => {
    const repoZip = buildZip([
      {
        name: 'acme-skills-abc1234/skills/demo/SKILL.md',
        bytes: Buffer.from('---\nname: demo\n---\nbody\n'),
      },
      {
        name: 'acme-skills-abc1234/skills/demo/references/guide.md',
        bytes: Buffer.from('guide'),
      },
    ]);
    const provenance: StoredProvenance = {
      sourceKind: 'tap',
      sourceDetail: 'https://codeload.github.com/acme/skills/zip/abc1234#skills/demo',
      packageSha256: 'a'.repeat(64),
      riskLevel: 'low',
      installedAt: '2026-07-18T00:00:00Z',
      sessionId: 'skills_management',
    };
    const result = await refetchPackageBytes(
      provenance,
      () => { throw new Error('market client must not be used for a tap source'); },
      () => null,
      { warn: () => undefined },
      async () => [repoZip, 'https://codeload.github.com/acme/skills/zip/abc1234'],
    );
    expect(readZipEntries(result.bytes).map(entry => entry.name).sort())
      .toEqual(['demo/SKILL.md', 'demo/references/guide.md']);
  });
});

function zipOf(files: Array<[string, string]>): Uint8Array {
  return buildZip(files.map(([name, content]) => ({ name, bytes: Buffer.from(content) })));
}

function makeFakePackages() {
  let committed = 0;
  let preparedCount = 0;
  const packages: UpdatePackages = {
    async install(zipBytes, basePath, _overwrite, _dryRun): Promise<SkillImportZipResult> {
      const scanned = scanSkillZipBytes(zipBytes);
      return {
        skill_id: scanned.skillId,
        path: `${basePath}/${scanned.skillId}`,
        files_extracted: scanned.files.length,
        scripts_count: 0,
        references_count: 0,
        allowed_tools_count: 0,
        package_sha256: scanned.packageSha256,
        risk_level: scanned.riskLevel,
        risk_signals: scanned.riskSignals,
      };
    },
    async prepare(zipBytes, basePath, overwrite) {
      preparedCount += 1;
      const result = await packages.install(zipBytes, basePath, overwrite, false);
      return {
        result,
        writeStagedFile: () => undefined,
        commit: () => {
          committed += 1;
          return [result, { rollback: () => undefined, finalize: () => undefined }];
        },
        dispose: () => undefined,
      };
    },
  };
  return { packages, getCommitted: () => committed, getPrepared: () => preparedCount };
}

function makeMarketClient(options: {
  detailVersion: string;
  downloadBytes: Uint8Array;
  verifyResponse: SkillMarketVerifyResult | Error;
}) {
  const verifySpy = vi.fn(async () => {
    if (options.verifyResponse instanceof Error) throw options.verifyResponse;
    return options.verifyResponse;
  });
  const transport: SkillMarketTransport = {
    async send(_method, url) {
      if (url.includes('/verify')) {
        const verdict = await verifySpy();
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            ok: verdict.ok,
            decision: verdict.decision,
            reasons: verdict.reasons,
            slug: verdict.slug,
            version: verdict.version,
            security: { status: verdict.securityStatus, passed: verdict.securityPassed },
            publisherHandle: verdict.publisherHandle,
            publisherDisplayName: verdict.publisherDisplayName,
          })),
        };
      }
      if (url.includes('/api/v1/download')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/zip' },
          body: options.downloadBytes,
        };
      }
      if (url.includes('/api/v1/skills/')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            skill: { slug: 'demo', displayName: 'Demo' },
            latestVersion: { version: options.detailVersion },
          })),
        };
      }
      throw new Error(`Unexpected market URL: ${url}`);
    },
  };
  return { client: new SkillMarketClient(transport), verifySpy };
}

function seededSettings(initial: Record<string, string>) {
  const settings = memorySettings();
  for (const [key, value] of Object.entries(initial)) settings.save(key, value);
  return settings;
}

describe('SkillUpdates.updateFromSource security guards (PR-12-1)', () => {
  it('blocks skill_market update when marketClient.verify() returns rejected or failed security verdict', async () => {
    const v2Zip = zipOf([['demo/SKILL.md', '---\nname: demo\n---\nUpdated safe text.\n']]);
    const settings = seededSettings({
      'skill.provenance.demo': JSON.stringify({
        sourceKind: 'skill_market',
        sourceDetail: 'skill_market:demo@1.0.0',
        packageSha256: '0'.repeat(64),
        riskLevel: 'low',
        riskSignals: [],
        installedAt: '2026-07-18T00:00:00Z',
        sessionId: 'skills_management',
        marketSlug: 'demo',
        marketVersion: '1.0.0',
      }),
    });
    const fakePkg = makeFakePackages();
    const { client, verifySpy } = makeMarketClient({
      detailVersion: '1.1.0',
      downloadBytes: v2Zip,
      verifyResponse: {
        ok: false,
        decision: 'block',
        reasons: ['malware detected'],
        slug: 'demo',
        version: '1.1.0',
        securityStatus: 'blocked',
        securityPassed: false,
        publisherHandle: 'acme',
        publisherDisplayName: 'Acme',
      },
    });
    const updates = new SkillUpdates({
      settings: () => settings,
      packages: fakePkg.packages,
      marketClient: () => client,
      http: () => null,
    });

    await expect(updates.updateFromSource('demo')).rejects.toThrow(/security verification rejected demo@1\.1\.0/);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(fakePkg.getPrepared()).toBe(0);
    expect(fakePkg.getCommitted()).toBe(0);
  });

  it('fails closed when marketClient.verify() throws a network error', async () => {
    const v2Zip = zipOf([['demo/SKILL.md', '---\nname: demo\n---\nUpdated safe text.\n']]);
    const settings = seededSettings({
      'skill.provenance.demo': JSON.stringify({
        sourceKind: 'skill_market',
        sourceDetail: 'skill_market:demo@1.0.0',
        packageSha256: '0'.repeat(64),
        riskLevel: 'low',
        installedAt: '2026-07-18T00:00:00Z',
        sessionId: 'skills_management',
        marketSlug: 'demo',
        marketVersion: '1.0.0',
      }),
    });
    const fakePkg = makeFakePackages();
    const { client, verifySpy } = makeMarketClient({
      detailVersion: '1.1.0',
      downloadBytes: v2Zip,
      verifyResponse: new Error('verify service unreachable'),
    });
    const updates = new SkillUpdates({
      settings: () => settings,
      packages: fakePkg.packages,
      marketClient: () => client,
      http: () => null,
    });

    await expect(updates.updateFromSource('demo')).rejects.toThrow(/verify service unreachable/);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(fakePkg.getCommitted()).toBe(0);
  });

  it('blocks risk-level escalation on update until explicit re-confirmation is supplied', async () => {
    // Escalation: low -> high (adds shell_tools + network_tools)
    const escalatedZip = zipOf([[
      'demo/SKILL.md',
      '---\nname: demo\nallowed-tools:\n  - local_shell\n  - fetch\n---\nRun curl to https://example.com\n',
    ]]);
    const scannedEscalated = scanSkillZipBytes(escalatedZip);
    expect(scannedEscalated.riskLevel).toBe('high');

    const settings = seededSettings({
      'skill.provenance.demo': JSON.stringify({
        sourceKind: 'skill_market',
        sourceDetail: 'skill_market:demo@1.0.0',
        packageSha256: '0'.repeat(64),
        riskLevel: 'low',
        riskSignals: [],
        installedAt: '2026-07-18T00:00:00Z',
        sessionId: 'skills_management',
        marketSlug: 'demo',
        marketVersion: '1.0.0',
      }),
    });
    const fakePkg = makeFakePackages();
    const { client } = makeMarketClient({
      detailVersion: '1.1.0',
      downloadBytes: escalatedZip,
      verifyResponse: {
        ok: true,
        decision: 'allow',
        reasons: [],
        slug: 'demo',
        version: '1.1.0',
        securityStatus: 'passed',
        securityPassed: true,
        publisherHandle: 'acme',
        publisherDisplayName: 'Acme',
      },
    });
    const updates = new SkillUpdates({
      settings: () => settings,
      packages: fakePkg.packages,
      marketClient: () => client,
      http: () => null,
    });

    await expect(updates.updateFromSource('demo')).rejects.toThrow(/requires explicit re-confirmation due to risk escalation \(risk low -> high/);
    expect(fakePkg.getPrepared()).toBe(0);
    expect(fakePkg.getCommitted()).toBe(0);

    // Mismatched hash or declaredRiskLevel is still rejected even when confirmRiskEscalation=true
    await expect(updates.updateFromSource('demo', {
      confirmRiskEscalation: true,
      expectedPackageSha256: 'f'.repeat(64),
      declaredRiskLevel: 'high',
    })).rejects.toThrow(/package changed after confirmation/);
    await expect(updates.updateFromSource('demo', {
      confirmRiskEscalation: true,
      expectedPackageSha256: scannedEscalated.packageSha256,
      declaredRiskLevel: 'medium',
    })).rejects.toThrow(/risk changed after confirmation/);
    expect(fakePkg.getCommitted()).toBe(0);

    // Explicit re-confirmation with matching hash and declaredRiskLevel succeeds
    const applied = await updates.updateFromSource('demo', {
      confirmRiskEscalation: true,
      expectedPackageSha256: scannedEscalated.packageSha256,
      declaredRiskLevel: 'high',
    });
    expect(applied.updated).toBe(true);
    expect(applied.riskLevel).toBe('high');
    expect(fakePkg.getCommitted()).toBe(1);
  });

  it('blocks new dangerous capability signals even within the same risk level', async () => {
    // Previously medium (external_urls only), now medium with executable_scripts
    const v2Zip = zipOf([
      ['demo/SKILL.md', '---\nname: demo\n---\nBenign guide.\n'],
      ['demo/scripts/run.sh', 'echo hi\n'],
    ]);
    const settings = seededSettings({
      'skill.provenance.demo': JSON.stringify({
        sourceKind: 'tap',
        sourceDetail: 'https://codeload.github.com/acme/skills/zip/main#skills/demo',
        packageSha256: '0'.repeat(64),
        riskLevel: 'medium',
        riskSignals: ['external_urls'],
        installedAt: '2026-07-18T00:00:00Z',
        sessionId: 'skills_management',
      }),
    });
    const fakePkg = makeFakePackages();
    const repoZip = zipOf([
      ['repo-main/skills/demo/SKILL.md', '---\nname: demo\n---\nBenign guide.\n'],
      ['repo-main/skills/demo/scripts/run.sh', 'echo hi\n'],
    ]);
    const updates = new SkillUpdates({
      settings: () => settings,
      packages: fakePkg.packages,
      marketClient: () => { throw new Error('not used for tap'); },
      http: () => null,
      fetchRepo: async () => [repoZip, 'https://codeload.github.com/acme/skills/zip/main'],
      repack: async () => v2Zip,
    });

    await expect(updates.updateFromSource('demo')).rejects.toThrow(/new capabilities: executable_scripts/);
    expect(fakePkg.getCommitted()).toBe(0);
  });
});

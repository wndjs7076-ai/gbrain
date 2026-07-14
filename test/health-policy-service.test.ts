import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPolicyAwareHealth, resolveCompiledHealthPolicy } from '../src/core/health-policy-service.ts';
import { resolveHealthPolicyForType } from '../src/core/schema-pack/health-policy.ts';
import {
  __setPackLocatorForTests,
  _resetPackLocatorForTests,
} from '../src/core/schema-pack/load-active.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { withEnv } from './helpers/with-env.ts';

const TEST_PACK_NAME = 'health-policy-test-pack';
const TEST_PACK_IDENTITY = /^health-policy-test-pack@1\.0\.0\+[a-f0-9]{8}$/;
const DEFAULT_PACK_IDENTITY = /^gbrain-base@1\.0\.0\+[a-f0-9]{8}$/;

let tmpDir: string;
let packPath: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-health-policy-'));
  packPath = join(tmpDir, 'pack.yaml');
  writeFileSync(packPath, `api_version: gbrain-schema-pack-v1
name: health-policy-test-pack
version: 1.0.0
description: Exact health policy test pack
extends: null
page_types:
  - name: source
    primitive: media
    health_policy:
      role: source
      link_expected: false
      timeline_expected: false
  - name: source-material
    primitive: media
  - name: note
    primitive: concept
link_types: []
`, 'utf8');
});

afterAll(() => {
  _resetPackLocatorForTests();
  _resetPackCacheForTests();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('health policy service resolution', () => {
  test('uses an explicit source config and compiles exact source and knowledge bindings', async () => {
    _resetPackCacheForTests();
    __setPackLocatorForTests((name) => name === TEST_PACK_NAME ? packPath : null);

    const requested: string[] = [];
    const engine = {
      executeRaw: async () => {
        throw new Error('a source-scoped request must not enumerate all sources');
      },
      getConfig: async (key: string) => {
        requested.push(key);
        if (key === 'schema_pack') return 'must-not-load';
        if (key === 'schema_pack.source.source-a') return TEST_PACK_NAME;
        throw new Error(`unexpected config key: ${key}`);
      },
    } as any;

    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        const resolved = await resolveCompiledHealthPolicy(engine, {
          cfg: null,
          remote: false,
          scope: { sourceIds: ['source-a'], sourceId: 'ignored-source' },
        });

        expect(requested).toEqual(['schema_pack', 'schema_pack.source.source-a']);
        expect(resolved.bindings).toEqual([
          {
            source_id: 'source-a',
            type: 'note',
            role: 'knowledge',
            link_expected: true,
            timeline_expected: false,
          },
          {
            source_id: 'source-a',
            type: 'source',
            role: 'source',
            link_expected: false,
            timeline_expected: false,
          },
          {
            source_id: 'source-a',
            type: 'source-material',
            role: 'source',
            link_expected: false,
            timeline_expected: false,
          },
        ]);
        expect(resolved.metadata).toEqual({
          resolution: 'pack',
          pack_identities: [expect.stringMatching(TEST_PACK_IDENTITY)],
          fallback_source_ids: [],
          errors: [],
        });
      });
    } finally {
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
    }
  });

  test('uses the bundled default only after successful null or undefined config reads', async () => {
    _resetPackLocatorForTests();
    _resetPackCacheForTests();

    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        for (const absentConfig of [null, undefined]) {
          const requested: string[] = [];
          const engine = {
            executeRaw: async () => {
              throw new Error('a source-scoped request must not enumerate all sources');
            },
            getConfig: async (key: string) => {
              requested.push(key);
              return absentConfig;
            },
          } as any;

          const resolved = await resolveCompiledHealthPolicy(engine, {
            cfg: null,
            remote: false,
            scope: { sourceId: 'source-a' },
          });

          expect(requested).toEqual(['schema_pack', 'schema_pack.source.source-a']);
          expect(resolved.bindings.filter((binding) =>
            binding.source_id === 'source-a' && (binding.type === 'concept' || binding.type === 'source')))
            .toEqual([
              {
                source_id: 'source-a',
                type: 'concept',
                role: 'knowledge',
                link_expected: true,
                timeline_expected: false,
              },
              {
                source_id: 'source-a',
                type: 'source',
                role: 'source',
                link_expected: false,
                timeline_expected: false,
              },
            ]);
          expect(resolved.bindings.find((binding) => binding.type === 'source-material')).toBeUndefined();
          expect(resolveHealthPolicyForType(resolved, 'source-a', 'source-material')).toEqual({
            role: 'source',
            link_expected: false,
            timeline_expected: false,
          });
          expect(resolved.metadata).toEqual({
            resolution: 'pack',
            pack_identities: [expect.stringMatching(DEFAULT_PACK_IDENTITY)],
            fallback_source_ids: [],
            errors: [],
          });
        }
      });
    } finally {
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
    }
  });

  test('normalizes federated, scalar fallback, and unscoped health service scopes', async () => {
    _resetPackCacheForTests();
    __setPackLocatorForTests((name) => name === TEST_PACK_NAME ? packPath : null);

    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        const cases = [
          {
            name: 'filtered federated scope wins over scalar',
            input: { sourceId: 'scalar', sourceIds: ['federated', '', 'federated'] },
            expectedScope: { sourceIds: ['federated'] },
            expectedConfigKeys: ['schema_pack', 'schema_pack.source.federated'],
            expectedEnumerations: 0,
          },
          {
            name: 'empty federated scope falls back to scalar',
            input: { sourceId: 'scalar', sourceIds: [] },
            expectedScope: { sourceIds: ['scalar'] },
            expectedConfigKeys: ['schema_pack', 'schema_pack.source.scalar'],
            expectedEnumerations: 0,
          },
          {
            name: 'filtered-empty federated scope falls back to scalar',
            input: { sourceId: 'scalar', sourceIds: [''] },
            expectedScope: { sourceIds: ['scalar'] },
            expectedConfigKeys: ['schema_pack', 'schema_pack.source.scalar'],
            expectedEnumerations: 0,
          },
          {
            name: 'no usable scope remains unscoped',
            input: { sourceId: '', sourceIds: [''] },
            expectedScope: undefined,
            expectedConfigKeys: ['schema_pack', 'schema_pack.source.whole-brain'],
            expectedEnumerations: 1,
          },
        ];

        for (const scenario of cases) {
          _resetPackCacheForTests();
          const requested: string[] = [];
          let enumerations = 0;
          let policyCalls = 0;
          let receivedScope: unknown;
          const engine = {
            executeRaw: async () => {
              enumerations += 1;
              return [{ source_id: 'whole-brain' }];
            },
            getConfig: async (key: string) => {
              requested.push(key);
              return key === 'schema_pack' ? null : TEST_PACK_NAME;
            },
            getPolicyAwareHealth: async (query: { scope?: unknown }) => {
              policyCalls += 1;
              receivedScope = query.scope;
              return { scenario: scenario.name };
            },
          } as any;

          await expect(getPolicyAwareHealth(engine, {
            cfg: null,
            remote: false,
            scope: scenario.input,
          }) as unknown as Promise<{ scenario: string }>).resolves.toEqual({ scenario: scenario.name });
          expect(receivedScope).toEqual(scenario.expectedScope);
          expect(requested).toEqual(scenario.expectedConfigKeys);
          expect(enumerations).toBe(scenario.expectedEnumerations);
          expect(policyCalls).toBe(1);
        }
      });
    } finally {
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
    }
  });

  test('maps UnknownPackError to unavailable fallback metadata', async () => {
    _resetPackCacheForTests();
    __setPackLocatorForTests(() => null);
    const engine = {
      executeRaw: async () => {
        throw new Error('a source-scoped request must not enumerate all sources');
      },
      getConfig: async (key: string) => key === 'schema_pack' ? null : 'not-installed',
    } as any;

    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        const resolved = await resolveCompiledHealthPolicy(engine, {
          cfg: null,
          remote: false,
          scope: { sourceId: 'source-a' },
        });
        expect(resolved.metadata).toEqual({
          resolution: 'fallback',
          pack_identities: [],
          fallback_source_ids: ['source-a'],
          errors: [{ source_id: 'source-a', code: 'pack_unavailable' }],
        });
      });
    } finally {
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
    }
  });

  test('maps FILE_NOT_FOUND loader errors to unavailable fallback metadata', async () => {
    _resetPackCacheForTests();
    __setPackLocatorForTests((name) => name === 'missing-file-pack'
      ? join(tmpDir, 'missing-file-pack.yaml')
      : null);
    const engine = {
      executeRaw: async () => {
        throw new Error('a source-scoped request must not enumerate all sources');
      },
      getConfig: async (key: string) => key === 'schema_pack' ? null : 'missing-file-pack',
    } as any;

    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        const resolved = await resolveCompiledHealthPolicy(engine, {
          cfg: null,
          remote: false,
          scope: { sourceId: 'source-a' },
        });
        expect(resolved.metadata).toEqual({
          resolution: 'fallback',
          pack_identities: [],
          fallback_source_ids: ['source-a'],
          errors: [{ source_id: 'source-a', code: 'pack_unavailable' }],
        });
      });
    } finally {
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
    }
  });

  test('maps parse, manifest, alias-cycle, and extends-depth pack failures to invalid fallback metadata', async () => {
    const paths = new Map<string, string>();
    const writePack = (name: string, manifest: unknown) => {
      const path = join(tmpDir, `${name}.json`);
      writeFileSync(path, JSON.stringify(manifest), 'utf8');
      paths.set(name, path);
    };
    const validPack = (name: string, extendsPack: string | null = null) => ({
      api_version: 'gbrain-schema-pack-v1',
      name,
      version: '1.0.0',
      description: 'Health policy error fixture',
      extends: extendsPack,
      page_types: [],
      link_types: [],
    });

    const parsePath = join(tmpDir, 'parse-invalid.json');
    writeFileSync(parsePath, '{', 'utf8');
    paths.set('parse-invalid', parsePath);
    writePack('manifest-invalid', {
      ...validPack('manifest-invalid'),
      version: 'not-semver',
    });
    writePack('alias-invalid', {
      ...validPack('alias-invalid'),
      page_types: [
        { name: 'a', primitive: 'concept', aliases: ['b'] },
        { name: 'b', primitive: 'concept', aliases: ['c'] },
        { name: 'c', primitive: 'concept', aliases: ['a'] },
      ],
    });
    for (let index = 0; index <= 8; index += 1) {
      writePack(
        `depth-invalid-${index}`,
        validPack(
          `depth-invalid-${index}`,
          index === 8 ? null : `depth-invalid-${index + 1}`,
        ),
      );
    }

    const invalidPacks = [
      'parse-invalid',
      'manifest-invalid',
      'alias-invalid',
      'depth-invalid-0',
    ];

    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        for (const packName of invalidPacks) {
          _resetPackCacheForTests();
          __setPackLocatorForTests((name) => paths.get(name) ?? null);
          const engine = {
            executeRaw: async () => {
              throw new Error('a source-scoped request must not enumerate all sources');
            },
            getConfig: async (key: string) => key === 'schema_pack' ? null : packName,
          } as any;

          const resolved = await resolveCompiledHealthPolicy(engine, {
            cfg: null,
            remote: false,
            scope: { sourceId: 'source-a' },
          });
          expect(resolved.metadata).toEqual({
            resolution: 'fallback',
            pack_identities: [],
            fallback_source_ids: ['source-a'],
            errors: [{ source_id: 'source-a', code: 'pack_invalid' }],
          });
        }
      });
    } finally {
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
    }
  });

  test('rethrows unexpected pack loading failures unchanged before policy SQL', async () => {
    const operationalFailure = new Error('pack storage I/O failed');
    _resetPackCacheForTests();
    __setPackLocatorForTests(() => {
      throw operationalFailure;
    });
    let policyCalls = 0;
    const engine = {
      executeRaw: async () => {
        throw new Error('a source-scoped request must not enumerate all sources');
      },
      getConfig: async (key: string) => key === 'schema_pack' ? null : 'operational-pack',
      getPolicyAwareHealth: async () => {
        policyCalls += 1;
        return {};
      },
    } as any;

    try {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        await expect(getPolicyAwareHealth(engine, {
          cfg: null,
          remote: false,
          scope: { sourceId: 'source-a' },
        })).rejects.toBe(operationalFailure);
        expect(policyCalls).toBe(0);
      });
    } finally {
      _resetPackLocatorForTests();
      _resetPackCacheForTests();
    }
  });
  test('propagates config read failures and does not emit a policy-aware health score', async () => {
    const configFailure = Object.assign(
      new Error('schema config read failed: relation "config" does not exist'),
      { code: '42P01' },
    );
    let healthCalls = 0;
    const engine = {
      executeRaw: async () => {
        throw new Error('a source-scoped request must not enumerate all sources');
      },
      getConfig: async () => {
        throw configFailure;
      },
      getPolicyAwareHealth: async () => {
        healthCalls += 1;
        return {};
      },
    } as any;

    await expect(getPolicyAwareHealth(engine, {
      cfg: null,
      remote: false,
      scope: { sourceId: 'source-a' },
    })).rejects.toBe(configFailure);
    expect(healthCalls).toBe(0);
  });
});

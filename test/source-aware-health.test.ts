import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { compileHealthPolicy } from '../src/core/schema-pack/health-policy.ts';
import type { BrainHealth, PolicyAwareHealth } from '../src/core/types.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;
const policy = compileHealthPolicy([
  {
    source_id: 'source-a',
    manifest: {
      page_types: [
        { name: 'concept', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: false } },
        { name: 'note', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: false } },
        { name: 'meeting', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: true } },
      ],
    },
  } as any,
  {
    source_id: 'source-b',
    manifest: {
      page_types: [
        { name: 'note', health_policy: { role: 'source', link_expected: false, timeline_expected: false } },
      ],
    },
  } as any,
]);

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw(
    `INSERT INTO sources (id, name)
     VALUES ('source-a', 'Source A'), ('source-b', 'Source B')
     ON CONFLICT (id) DO NOTHING`,
  );
});

async function page(slug: string, sourceId: string, type: string) {
  await engine.putPage(
    slug,
    { type: type as any, title: slug, compiled_truth: 'synthetic', timeline: '' },
    { sourceId },
  );
}

async function embeddedChunk(slug: string, sourceId: string) {
  await engine.upsertChunks(
    slug,
    [{ chunk_index: 0, chunk_text: 'synthetic evidence', chunk_source: 'compiled_truth' }],
    { sourceId },
  );
  await engine.executeRaw(
    `UPDATE content_chunks c
        SET embedded_at = NOW()
       FROM pages p
      WHERE p.id = c.page_id AND p.source_id = $1 AND p.slug = $2`,
    [sourceId, slug],
  );
}

async function link(from: string, to: string, fromSourceId = 'source-a', toSourceId = 'source-a') {
  await engine.addLink(
    from,
    to,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { fromSourceId, toSourceId },
  );
}

async function health(sourceId?: string): Promise<PolicyAwareHealth> {
  return engine.getPolicyAwareHealth({ policy, scope: sourceId ? { sourceId } : undefined });
}

type PublicHealth = BrainHealth & PolicyAwareHealth;

async function operationHealth(sourceId: string, allowedSources?: string[]): Promise<PublicHealth> {
  const ctx: OperationContext = {
    engine,
    config: {} as OperationContext['config'],
    logger: console as OperationContext['logger'],
    dryRun: false,
    remote: true,
    sourceId,
    ...(allowedSources ? { auth: { allowedSources } as OperationContext['auth'] } : {}),
  };
  return operationsByName.get_health.handler(ctx, {}) as Promise<PublicHealth>;
}

describe('source-aware policy health (PGLite)', () => {
  test('empty graph gives every zero-universe component full marks', async () => {
    const result = await health();
    expect(result.live_role_counts).toEqual({ knowledge_pages: 0, source_pages: 0, excluded_pages: 0 });
    expect(result.knowledge_no_inbound_pages).toBe(0);
    expect(result.knowledge_island_pages).toBe(0);
    expect(result.knowledge_brain_score).toBe(100);
  });

  test('source-only embedded pages and source-role links do not affect knowledge scores', async () => {
    await page('k/index', 'source-a', 'concept');
    await page('k/linked', 'source-a', 'concept');
    await link('k/index', 'k/linked');
    for (const slug of ['sources/a', 'sources/b', 'sources/c', 'sources/d']) {
      await page(slug, 'source-b', 'note');
      await embeddedChunk(slug, 'source-b');
    }
    await link('sources/a', 'k/index', 'source-b', 'source-a');

    const result = await health();
    expect(result.live_role_counts).toEqual({ knowledge_pages: 2, source_pages: 4, excluded_pages: 0 });
    expect(result.knowledge_link_expected_pages).toBe(2);
    expect(result.knowledge_link_density).toBe(0.5);
    expect(result.knowledge_no_inbound_pages).toBe(1);
    expect(result.knowledge_island_pages).toBe(0);
    expect(result.knowledge_embed_coverage_score).toBe(0);
    expect(result.source_no_inbound_pages).toBe(4);
    expect(result.source_island_pages).toBe(3);
    expect(result.knowledge_brain_score).toBe(53);
  });

  test('source-light reachable cycle scores 100 while source island stays informational', async () => {
    for (const slug of ['k/a', 'k/b', 'k/c', 'k/d']) {
      await page(slug, 'source-a', 'concept');
      await embeddedChunk(slug, 'source-a');
    }
    await page('sources/only', 'source-b', 'note');
    await embeddedChunk('sources/only', 'source-b');
    await link('k/a', 'k/b');
    await link('k/a', 'k/c');
    await link('k/a', 'k/d');
    await link('k/d', 'k/a');

    const result = await health();
    expect(result.knowledge_link_density).toBe(1);
    expect(result.knowledge_island_pages).toBe(0);
    expect(result.source_island_pages).toBe(1);
    expect(result.knowledge_brain_score).toBe(100);
  });

  test('soft-deleted candidates and endpoints use live graph predicates', async () => {
    await page('k/deleted-source', 'source-a', 'concept');
    await page('k/target', 'source-a', 'concept');
    await link('k/deleted-source', 'k/target');
    await embeddedChunk('k/deleted-source', 'source-a');
    await engine.executeRaw(
      `UPDATE pages SET deleted_at = NOW() WHERE source_id = 'source-a' AND slug = 'k/deleted-source'`,
    );

    await page('k/outbound', 'source-a', 'concept');
    await page('sources/deleted-target', 'source-b', 'note');
    await link('k/outbound', 'sources/deleted-target', 'source-a', 'source-b');
    await engine.executeRaw(
      `UPDATE pages SET deleted_at = NOW() WHERE source_id = 'source-b' AND slug = 'sources/deleted-target'`,
    );

    const result = await health();
    expect(result.live_role_counts.knowledge_pages).toBe(2);
    expect(result.knowledge_no_inbound_pages).toBe(2);
    expect(result.knowledge_island_pages).toBe(2);
    expect(result.live_role_counts.source_pages).toBe(0);
    expect(result.knowledge_embed_coverage_score).toBe(0);
    expect(result.knowledge_no_dead_links_score).toBe(10);
  });

  test('timeline coverage uses only timeline-expected live knowledge pages', async () => {
    await page('meetings/one', 'source-a', 'meeting');
    await page('meetings/two', 'source-a', 'meeting');
    await page('sources/timeline', 'source-b', 'note');
    await engine.addTimelineEntry(
      'meetings/one',
      { date: '2026-01-01', summary: 'Synthetic meeting' },
      { sourceId: 'source-a' },
    );
    await engine.addTimelineEntry(
      'sources/timeline',
      { date: '2026-01-01', summary: 'Synthetic source event' },
      { sourceId: 'source-b' },
    );

    const result = await health();
    expect(result.knowledge_timeline_expected_pages).toBe(2);
    expect(result.knowledge_timeline_coverage).toBe(0.5);
    expect(result.knowledge_timeline_coverage_score).toBe(8);
  });

  test('the same type can have divergent policies across sources', async () => {
    await page('shared/note', 'source-a', 'note');
    await page('shared/note', 'source-b', 'note');
    await embeddedChunk('shared/note', 'source-b');
    await link('shared/note', 'shared/note', 'source-b', 'source-a');

    const sourceA = await health('source-a');
    const sourceB = await health('source-b');
    expect(sourceA.live_role_counts).toEqual({ knowledge_pages: 1, source_pages: 0, excluded_pages: 0 });
    expect(sourceB.live_role_counts).toEqual({ knowledge_pages: 0, source_pages: 1, excluded_pages: 0 });
    expect(sourceA.knowledge_embed_coverage_score).toBe(0);
    expect(sourceA.knowledge_link_density).toBe(0);
    expect(sourceA.knowledge_no_inbound_pages).toBe(1);
    expect(sourceA.knowledge_island_pages).toBe(1);
    expect(sourceA.knowledge_brain_score).toBe(25);
    expect(sourceB.knowledge_embed_coverage_score).toBe(35);
    expect(sourceB.knowledge_brain_score).toBe(100);
  });

  test('scoped dead links do not reveal whether a foreign target exists, while unscoped health retains whole-brain semantics', async () => {
    await page('k/sender', 'source-a', 'concept');
    await page('foreign/target', 'source-b', 'concept');
    await link('k/sender', 'foreign/target', 'source-a', 'source-b');

    const scopedWithForeignTarget = await engine.getPolicyAwareHealth({
      policy,
      scope: { sourceId: 'source-a' },
    });
    expect(scopedWithForeignTarget).toEqual({
      knowledge_metric_version: 1,
      policy_metadata: policy.metadata,
      live_role_counts: { knowledge_pages: 1, source_pages: 0, excluded_pages: 0 },
      knowledge_link_expected_pages: 1,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 1,
      knowledge_island_pages: 1,
      source_no_inbound_pages: 0,
      source_island_pages: 0,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 0,
      knowledge_timeline_coverage: 1,
      knowledge_brain_score: 15,
      knowledge_embed_coverage_score: 0,
      knowledge_link_density_score: 0,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 0,
      knowledge_no_dead_links_score: 0,
    });

    const unscopedWithForeignTarget = await engine.getPolicyAwareHealth({ policy });
    expect(unscopedWithForeignTarget).toEqual({
      knowledge_metric_version: 1,
      policy_metadata: policy.metadata,
      live_role_counts: { knowledge_pages: 2, source_pages: 0, excluded_pages: 0 },
      knowledge_link_expected_pages: 2,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 1,
      knowledge_island_pages: 0,
      source_no_inbound_pages: 0,
      source_island_pages: 0,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 0.5,
      knowledge_timeline_coverage: 1,
      knowledge_brain_score: 53,
      knowledge_embed_coverage_score: 0,
      knowledge_link_density_score: 13,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 15,
      knowledge_no_dead_links_score: 10,
    });

    await engine.executeRaw(
      `DELETE FROM links
        WHERE from_page_id = (SELECT id FROM pages WHERE source_id = 'source-a' AND slug = 'k/sender')
          AND to_page_id = (SELECT id FROM pages WHERE source_id = 'source-b' AND slug = 'foreign/target')`,
    );
    await engine.executeRaw('ALTER TABLE links DROP CONSTRAINT IF EXISTS links_to_page_id_fkey');
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id)
       SELECT id, -1 FROM pages WHERE source_id = 'source-a' AND slug = 'k/sender'`,
    );

    const scopedWithAbsentTarget = await engine.getPolicyAwareHealth({
      policy,
      scope: { sourceId: 'source-a' },
    });
    expect(scopedWithAbsentTarget).toEqual(scopedWithForeignTarget);
  });
  test('legacy getHealth output remains legacy-only', async () => {
    await page('k/legacy', 'source-a', 'concept');
    const legacy = await engine.getHealth();
    expect(legacy).toHaveProperty('page_count');
    expect(legacy).toHaveProperty('orphan_pages');
    expect(legacy).not.toHaveProperty('knowledge_metric_version');
  });
  test('public health scopes legacy metrics and policy metrics, with federated scope winning', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name)
       VALUES ('foreign-a', 'Foreign A'), ('foreign-b', 'Foreign B')
       ON CONFLICT (id) DO NOTHING`,
    );
    await engine.setConfig('schema_pack.source.foreign-a', 'missing-foreign-health-pack');
    await engine.setConfig('schema_pack.source.foreign-b', 'missing-foreign-health-pack');

    await page('people/scalar', 'source-a', 'person');
    await embeddedChunk('people/scalar', 'source-a');
    await page('people/federated', 'source-b', 'person');
    await engine.upsertChunks(
      'people/federated',
      [{ chunk_index: 0, chunk_text: 'unembedded federated evidence', chunk_source: 'compiled_truth' }],
      { sourceId: 'source-b' },
    );
    await page('people/foreign-inbound', 'foreign-a', 'person');
    await page('people/foreign-timeline', 'foreign-b', 'person');
    await link('people/foreign-inbound', 'people/scalar', 'foreign-a', 'source-a');
    await link('people/scalar', 'people/federated', 'source-a', 'source-b');
    await engine.addTimelineEntry(
      'people/foreign-timeline',
      { date: '2026-01-01', summary: 'Foreign-only timeline entry' },
      { sourceId: 'foreign-b' },
    );

    const unscoped = await engine.getHealth();
    expect(unscoped.page_count).toBe(4);
    expect(unscoped.most_connected[0]).toEqual({ slug: 'people/scalar', link_count: 2 });
    const directFederated = await engine.getHealth({ sourceId: 'source-a', sourceIds: ['source-b'] });
    expect(directFederated).toMatchObject({
      page_count: 1,
      missing_embeddings: 1,
      most_connected: [{ slug: 'people/federated', link_count: 0 }],
    });

    const scalar = await operationHealth('source-a');
    expect(scalar).toMatchObject({
      page_count: 1,
      embed_coverage: 1,
      stale_pages: 0,
      orphan_pages: 1,
      missing_embeddings: 0,
      brain_score: 35,
      dead_links: 1,
      link_coverage: 0,
      timeline_coverage: 0,
      most_connected: [{ slug: 'people/scalar', link_count: 0 }],
      embed_coverage_score: 35,
      link_density_score: 0,
      timeline_coverage_score: 0,
      no_orphans_score: 0,
      no_dead_links_score: 0,
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 1, source_pages: 0, excluded_pages: 0 },
      knowledge_link_expected_pages: 1,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 1,
      knowledge_island_pages: 1,
      source_no_inbound_pages: 0,
      source_island_pages: 0,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 0,
      knowledge_timeline_coverage: 1,
      knowledge_brain_score: 50,
      knowledge_embed_coverage_score: 35,
      knowledge_link_density_score: 0,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 0,
      knowledge_no_dead_links_score: 0,
      policy_metadata: {
        resolution: 'pack',
        pack_identities: [expect.stringMatching(/^gbrain-base-v2@1\.0\.0\+[a-f0-9]{8}$/)],
        fallback_source_ids: [],
        errors: [],
      },
    });

    const federated = await operationHealth('source-a', ['source-b']);
    expect(federated).toMatchObject({
      page_count: 1,
      embed_coverage: 0,
      stale_pages: 0,
      orphan_pages: 1,
      missing_embeddings: 1,
      brain_score: 10,
      dead_links: 0,
      link_coverage: 0,
      timeline_coverage: 0,
      most_connected: [{ slug: 'people/federated', link_count: 0 }],
      embed_coverage_score: 0,
      link_density_score: 0,
      timeline_coverage_score: 0,
      no_orphans_score: 0,
      no_dead_links_score: 10,
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 1, source_pages: 0, excluded_pages: 0 },
      knowledge_link_expected_pages: 1,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 1,
      knowledge_island_pages: 1,
      source_no_inbound_pages: 0,
      source_island_pages: 0,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 0,
      knowledge_timeline_coverage: 1,
      knowledge_brain_score: 25,
      knowledge_embed_coverage_score: 0,
      knowledge_link_density_score: 0,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 0,
      knowledge_no_dead_links_score: 10,
    });
    expect(federated.policy_metadata.errors).toEqual([]);
  });
});

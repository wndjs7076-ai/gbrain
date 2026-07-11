import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { compileHealthPolicy } from '../src/core/schema-pack/health-policy.ts';
import type { PolicyAwareHealth } from '../src/core/types.ts';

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

describe('source-aware policy health (PGLite)', () => {
  test('empty graph gives every zero-universe component full marks', async () => {
    const result = await health();
    expect(result.live_role_counts).toEqual({ knowledge_pages: 0, source_pages: 0, excluded_pages: 0 });
    expect(result.knowledge_no_inbound_pages).toBe(0);
    expect(result.knowledge_island_pages).toBe(0);
    expect(result.knowledge_brain_score).toBe(100);
  });

  test('source-heavy graph excludes source islands from the knowledge score', async () => {
    await page('k/index', 'source-a', 'concept');
    await page('k/linked', 'source-a', 'concept');
    await link('k/index', 'k/linked');
    for (const slug of ['sources/a', 'sources/b', 'sources/c', 'sources/d']) {
      await page(slug, 'source-b', 'note');
      await embeddedChunk(slug, 'source-b');
    }

    const result = await health();
    expect(result.live_role_counts).toEqual({ knowledge_pages: 2, source_pages: 4, excluded_pages: 0 });
    expect(result.knowledge_link_expected_pages).toBe(2);
    expect(result.knowledge_link_density).toBe(0.5);
    expect(result.knowledge_no_inbound_pages).toBe(1);
    expect(result.knowledge_island_pages).toBe(0);
    expect(result.source_no_inbound_pages).toBe(4);
    expect(result.source_island_pages).toBe(4);
    expect(result.knowledge_brain_score).toBe(88);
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

    const sourceA = await health('source-a');
    const sourceB = await health('source-b');
    expect(sourceA.live_role_counts).toEqual({ knowledge_pages: 1, source_pages: 0, excluded_pages: 0 });
    expect(sourceB.live_role_counts).toEqual({ knowledge_pages: 0, source_pages: 1, excluded_pages: 0 });
  });

  test('legacy getHealth output remains legacy-only', async () => {
    await page('k/legacy', 'source-a', 'concept');
    const legacy = await engine.getHealth();
    expect(legacy).toHaveProperty('page_count');
    expect(legacy).toHaveProperty('orphan_pages');
    expect(legacy).not.toHaveProperty('knowledge_metric_version');
  });
});

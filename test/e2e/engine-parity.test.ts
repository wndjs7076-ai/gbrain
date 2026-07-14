/**
 * Engine Parity E2E
 *
 * searchKeyword differs structurally between the two engines: Postgres uses
 * a CTE that ranks pages then picks the best chunk, while PGLite returns
 * chunks directly. Parity coverage ensures source-aware ranking remains
 * semantically equivalent.
 *
 * Strategy: seed identical corpora into both engines, run identical queries,
 * assert top-5 slug ordering matches.
 *
 * Gated by DATABASE_URL — skips gracefully if no real Postgres. Always runs
 * the PGLite half so the seed/query path is at least exercised.
 */

import { compileHealthPolicy } from '../../src/core/schema-pack/health-policy.ts';
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import type { BrainHealth, ChunkInput, PolicyAwareHealth, SearchResult } from '../../src/core/types.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { hasDatabase, setupDB, teardownDB, getEngine } from './helpers.ts';

const SKIP_PG = !hasDatabase();
const describeBoth = SKIP_PG ? describe.skip : describe;

function basisEmbedding(idx: number, dim = 1536): Float32Array {
  const emb = new Float32Array(dim);
  emb[idx % dim] = 1.0;
  return emb;
}

interface SeedPage {
  slug: string;
  type: 'writing' | 'concept' | 'note' | 'person' | 'company';
  title: string;
  body: string;
  embeddingDim: number;
}

const SEED_PAGES: SeedPage[] = [
  {
    slug: 'originals/talks/article-outline-fat-code',
    type: 'writing',
    title: 'Fat Code Thin Harness — Part 3',
    body: 'fat code thin harness pattern part 3 production case studies',
    embeddingDim: 7,
  },
  {
    slug: 'concepts/fat-code-thin-harness',
    type: 'concept',
    title: 'Fat Code Thin Harness',
    body: 'reusable concept fat code thin harness architecture',
    embeddingDim: 14,
  },
  {
    slug: 'openclaw/chat/2026-04-15',
    type: 'note',
    title: '2026-04-15 chat',
    body:
      'fat code thin harness fat code thin harness discussion went on at length, ' +
      'fat code thin harness came up again and again, fat code thin harness fat code thin harness.',
    embeddingDim: 8,
  },
  {
    slug: 'openclaw/chat/2026-04-16',
    type: 'note',
    title: '2026-04-16 chat',
    body:
      'fat code thin harness once more, fat code thin harness fat code thin harness, ' +
      'still talking about fat code thin harness fat code thin harness.',
    embeddingDim: 9,
  },
  {
    slug: 'people/example-founder',
    type: 'person',
    title: 'Example Founder',
    body: 'example founder unrelated content for distraction',
    embeddingDim: 50,
  },
];

async function seedEngine(eng: BrainEngine) {
  for (const p of SEED_PAGES) {
    await eng.putPage(p.slug, {
      type: p.type,
      title: p.title,
      compiled_truth: p.body,
      timeline: '',
    });
    const chunks: ChunkInput[] = [
      {
        chunk_index: 0,
        chunk_text: p.body,
        chunk_source: 'compiled_truth',
        embedding: basisEmbedding(p.embeddingDim),
        token_count: p.body.split(/\s+/).length,
      },
    ];
    await eng.upsertChunks(p.slug, chunks);
  }
}

const QUERIES = [
  'fat code thin harness',
  'fat code thin harness part 3',
  'fat code production',
];

describeBoth('Engine parity — Postgres vs PGLite', () => {
  let pgEngine: BrainEngine;
  let pgliteEngine: PGLiteEngine;

  beforeAll(async () => {
    pgEngine = await setupDB();
    await seedEngine(pgEngine);

    pgliteEngine = new PGLiteEngine();
    await pgliteEngine.connect({});
    await pgliteEngine.initSchema();
    await seedEngine(pgliteEngine);
  }, 90_000);

  afterAll(async () => {
    await pgliteEngine.disconnect();
    await teardownDB();
  }, 30_000);

  for (const q of QUERIES) {
    test(`searchKeyword: top-5 slugs match for "${q}"`, async () => {
      const pgResults = await pgEngine.searchKeyword(q, { limit: 5 });
      const pgliteResults = await pgliteEngine.searchKeyword(q, { limit: 5 });

      const pgSlugs = pgResults.map((r: SearchResult) => r.slug);
      const pgliteSlugs = pgliteResults.map((r: SearchResult) => r.slug);

      // Top result MUST match (the swamp-resistance guarantee).
      expect(pgSlugs[0]).toBe(pgliteSlugs[0]);
      // Sets should match (allowing some ordering drift on lower-ranked
      // results since FTS rank function differences between engines are
      // out of scope for this fix).
      expect(new Set(pgSlugs)).toEqual(new Set(pgliteSlugs));
    });
  }

  test('searchVector: top result matches between engines', async () => {
    const queryVec = basisEmbedding(7); // article direction
    const pgResults = await pgEngine.searchVector(queryVec, { limit: 5 });
    const pgliteResults = await pgliteEngine.searchVector(queryVec, { limit: 5 });

    expect(pgResults[0]?.slug).toBe(pgliteResults[0]?.slug);
  });

  test('hard-exclude is consistent across engines', async () => {
    // Both engines should hide test/ pages by default; both should opt
    // them back in via include_slug_prefixes.
    await pgEngine.putPage('test/parity-fixture', {
      type: 'note',
      title: 'parity test fixture',
      compiled_truth: 'parity test fixture content',
      timeline: '',
    });
    await pgEngine.upsertChunks('test/parity-fixture', [{
      chunk_index: 0,
      chunk_text: 'parity test fixture content',
      chunk_source: 'compiled_truth',
      embedding: basisEmbedding(20),
      token_count: 5,
    }] satisfies ChunkInput[]);

    await pgliteEngine.putPage('test/parity-fixture', {
      type: 'note',
      title: 'parity test fixture',
      compiled_truth: 'parity test fixture content',
      timeline: '',
    });
    await pgliteEngine.upsertChunks('test/parity-fixture', [{
      chunk_index: 0,
      chunk_text: 'parity test fixture content',
      chunk_source: 'compiled_truth',
      embedding: basisEmbedding(20),
      token_count: 5,
    }] satisfies ChunkInput[]);

    const pgDefault = await pgEngine.searchKeyword('parity test fixture');
    const pgliteDefault = await pgliteEngine.searchKeyword('parity test fixture');
    expect(pgDefault.map((r: SearchResult) => r.slug)).not.toContain('test/parity-fixture');
    expect(pgliteDefault.map((r: SearchResult) => r.slug)).not.toContain('test/parity-fixture');

    const pgOptIn = await pgEngine.searchKeyword('parity test fixture', {
      include_slug_prefixes: ['test/'],
    });
    const pgliteOptIn = await pgliteEngine.searchKeyword('parity test fixture', {
      include_slug_prefixes: ['test/'],
    });
    expect(pgOptIn.map((r: SearchResult) => r.slug)).toContain('test/parity-fixture');
    expect(pgliteOptIn.map((r: SearchResult) => r.slug)).toContain('test/parity-fixture');
  });

  test('detail=high produces a different ranking than default on at least one engine', async () => {
    // Source-boost gates on `detail !== 'high'`. If the gate works on both
    // engines, the ordering for `detail=high` should differ from default in
    // any case where the swamp / curated pages have different raw scores.
    //
    // Postgres's CTE ranks pages then picks best chunk; ts_rank normalizes
    // by doc length so chat pages don't always swamp at the page level.
    // PGLite scores chunks directly — chat chunks beat article chunks on
    // raw ts_rank. The two engines need different parity contracts here.
    //
    // Common assertion that holds on both: detail=high must include the
    // chat pages in its result set (they're not filtered by detail), and
    // the result set should not be identical to default-detail (the boost
    // must be doing _something_ visible).
    const pgDefault = await pgEngine.searchKeyword('fat code thin harness', { limit: 5 });
    const pgHigh = await pgEngine.searchKeyword('fat code thin harness', { detail: 'high', limit: 5 });
    const pgliteDefault = await pgliteEngine.searchKeyword('fat code thin harness', { limit: 5 });
    const pgliteHigh = await pgliteEngine.searchKeyword('fat code thin harness', { detail: 'high', limit: 5 });

    // Chat pages must be present in detail=high results on both engines.
    expect(pgHigh.some((r: SearchResult) => r.slug.startsWith('openclaw/chat/'))).toBe(true);
    expect(pgliteHigh.some((r: SearchResult) => r.slug.startsWith('openclaw/chat/'))).toBe(true);

    // The boost must be doing something — at least one engine's ordering
    // should change between default and detail=high.
    const pgChanged = pgDefault.map((r: SearchResult) => r.slug).join(',') !== pgHigh.map((r: SearchResult) => r.slug).join(',');
    const pgliteChanged = pgliteDefault.map((r: SearchResult) => r.slug).join(',') !== pgliteHigh.map((r: SearchResult) => r.slug).join(',');
    expect(pgChanged || pgliteChanged).toBe(true);
  });

  // v0.39.3.0 T3 — provenance write+read parity (WARN-8 + CV5).
  // Both engines must write the same 4 provenance columns (source_kind,
  // source_uri, ingested_via, ingested_at) on putPage AND surface them
  // on getPage. A drift here would mean `gbrain migrate --to supabase`
  // silently loses half a user's provenance audit trail.
  test('provenance columns: putPage writes + getPage returns identical shape on both engines', async () => {
    const slug = 'wiki/provenance-parity';
    const input = {
      type: 'note' as const,
      title: 'Provenance Parity Test',
      compiled_truth: 'body',
      timeline: '',
      source_kind: 'capture-cli',
      source_uri: 'file:///tmp/parity.md',
      ingested_via: 'put_page',
    };
    await pgEngine.putPage(slug, input);
    await pgliteEngine.putPage(slug, input);

    const pgPage = await pgEngine.getPage(slug);
    const pglitePage = await pgliteEngine.getPage(slug);

    expect(pgPage).not.toBeNull();
    expect(pglitePage).not.toBeNull();

    // All 4 provenance fields must match across engines.
    expect(pgPage!.source_kind).toBe('capture-cli');
    expect(pglitePage!.source_kind).toBe('capture-cli');
    expect(pgPage!.source_uri).toBe('file:///tmp/parity.md');
    expect(pglitePage!.source_uri).toBe('file:///tmp/parity.md');
    expect(pgPage!.ingested_via).toBe('put_page');
    expect(pglitePage!.ingested_via).toBe('put_page');
    // ingested_at is server-stamped; both engines must populate a Date
    // (not Date drift across engines — the assertion is structural).
    expect(pgPage!.ingested_at).toBeInstanceOf(Date);
    expect(pglitePage!.ingested_at).toBeInstanceOf(Date);
  });

  test('provenance COALESCE-preserve UPDATE: parity on both engines (CV12)', async () => {
    // First write with provenance.
    const slug = 'wiki/provenance-preserve-parity';
    await pgEngine.putPage(slug, {
      type: 'note',
      title: 'V1',
      compiled_truth: 'body v1',
      timeline: '',
      source_kind: 'capture-cli',
      ingested_via: 'put_page',
    });
    await pgliteEngine.putPage(slug, {
      type: 'note',
      title: 'V1',
      compiled_truth: 'body v1',
      timeline: '',
      source_kind: 'capture-cli',
      ingested_via: 'put_page',
    });

    // Second write WITHOUT provenance — both engines must preserve
    // the first-write audit trail via COALESCE-preserve UPDATE.
    await pgEngine.putPage(slug, {
      type: 'note',
      title: 'V2',
      compiled_truth: 'body v2',
      timeline: '',
    });
    await pgliteEngine.putPage(slug, {
      type: 'note',
      title: 'V2',
      compiled_truth: 'body v2',
      timeline: '',
    });

    const pgPage = await pgEngine.getPage(slug);
    const pglitePage = await pgliteEngine.getPage(slug);

    // Provenance preserved on BOTH engines (CV12 first-write-wins).
    expect(pgPage!.source_kind).toBe('capture-cli');
    expect(pglitePage!.source_kind).toBe('capture-cli');
    expect(pgPage!.ingested_via).toBe('put_page');
    expect(pglitePage!.ingested_via).toBe('put_page');
    // Page title updated (proves the UPDATE actually fired).
    expect(pgPage!.title).toBe('V2');
    expect(pglitePage!.title).toBe('V2');
  });

  test('v0.41.19.0 deletePages parity: both engines return same confirmed-deleted slugs', async () => {
    const realSlugs = ['wiki/dpp-1', 'wiki/dpp-2', 'wiki/dpp-3'];
    for (const slug of realSlugs) {
      await pgEngine.putPage(slug, {
        type: 'note', title: slug, compiled_truth: 'body', timeline: '',
      });
      await pgliteEngine.putPage(slug, {
        type: 'note', title: slug, compiled_truth: 'body', timeline: '',
      });
    }

    // Mix real + ghost slugs. D6: only real ones come back.
    const allSlugs = [...realSlugs, 'wiki/dpp-ghost-a', 'wiki/dpp-ghost-b'];
    const pgDeleted = await pgEngine.deletePages(allSlugs, { sourceId: 'default' });
    const pgliteDeleted = await pgliteEngine.deletePages(allSlugs, { sourceId: 'default' });

    expect(pgDeleted.sort()).toEqual(realSlugs.sort());
    expect(pgliteDeleted.sort()).toEqual(realSlugs.sort());

    // Pages actually gone on both engines.
    for (const slug of realSlugs) {
      const pg = await pgEngine.getPage(slug);
      const pglite = await pgliteEngine.getPage(slug);
      expect(pg).toBeNull();
      expect(pglite).toBeNull();
    }
  });

  test('v114 (#1941) listLinkSources parity: same ordered provenance counts on both engines', async () => {
    const mk = async (eng: BrainEngine) => {
      for (const s of ['lsp-a', 'lsp-b', 'lsp-c']) {
        await eng.putPage(s, { type: 'note', title: s, compiled_truth: 'b', timeline: '' });
      }
      // citation-graph:2, manual:1 — exercises count DESC + the kebab regex.
      await eng.addLink('lsp-a', 'lsp-b', '', 'cites', 'citation-graph');
      await eng.addLink('lsp-a', 'lsp-c', '', 'cites', 'citation-graph');
      await eng.addLink('lsp-b', 'lsp-c', '', 'rel', 'manual');
    };
    await mk(pgEngine);
    await mk(pgliteEngine);

    const pg = await pgEngine.listLinkSources({ sourceId: 'default' });
    const pglite = await pgliteEngine.listLinkSources({ sourceId: 'default' });

    const norm = (rows: { link_source: string | null; count: number }[]) =>
      rows.filter(r => r.link_source === 'citation-graph' || r.link_source === 'manual');
    expect(norm(pg)).toEqual(norm(pglite));
    // citation-graph (2) must order before manual (1) on both engines.
    const cgIdx = pg.findIndex(r => r.link_source === 'citation-graph');
    const mIdx = pg.findIndex(r => r.link_source === 'manual');
    expect(cgIdx).toBeLessThan(mIdx);
  });

  test('v0.41.19.0 resolveSlugsByPaths parity: same Map on both engines', async () => {
    const seedSql = `
      INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, timeline, frontmatter)
        VALUES ('default', $1, $2, 'note', 't', 'b', '', '{}'::jsonb)
        ON CONFLICT (source_id, slug) DO UPDATE SET source_path = EXCLUDED.source_path
    `;
    await pgEngine.executeRaw(seedSql, ['wiki/rsp-1', 'wiki/rsp-1.md']);
    await pgEngine.executeRaw(seedSql, ['wiki/rsp-2', 'wiki/rsp-2.md']);
    await pgliteEngine.executeRaw(seedSql, ['wiki/rsp-1', 'wiki/rsp-1.md']);
    await pgliteEngine.executeRaw(seedSql, ['wiki/rsp-2', 'wiki/rsp-2.md']);

    const paths = ['wiki/rsp-1.md', 'wiki/rsp-2.md', 'wiki/rsp-missing.md'];
    const pgMap = await pgEngine.resolveSlugsByPaths(paths, { sourceId: 'default' });
    const pgliteMap = await pgliteEngine.resolveSlugsByPaths(paths, { sourceId: 'default' });

    expect(pgMap.size).toBe(2);
    expect(pgliteMap.size).toBe(2);
    expect(pgMap.get('wiki/rsp-1.md')).toBe('wiki/rsp-1');
    expect(pgliteMap.get('wiki/rsp-1.md')).toBe('wiki/rsp-1');
    expect(pgMap.get('wiki/rsp-2.md')).toBe('wiki/rsp-2');
    expect(pgliteMap.get('wiki/rsp-2.md')).toBe('wiki/rsp-2');
    expect(pgMap.get('wiki/rsp-missing.md')).toBeUndefined();
    expect(pgliteMap.get('wiki/rsp-missing.md')).toBeUndefined();
  });

  // v0.41.29.0 — findOrphanPages source scoping parity. Real Postgres
  // coverage for the postgres.js `sql` scalar fragment + `= ANY(${arr}::text[])`
  // array binding (a documented footgun class — the jsonb double-encode saga).
  // PGLite logic is pinned in test/orphans-source-scope.test.ts; this asserts
  // the Postgres SQL produces the same scoped sets. Cross-source inbound
  // (src-b → src-a) must NOT make the target an orphan of src-a (A2).
  test('v0.41.29.0 findOrphanPages source scoping parity (scalar + federated)', async () => {
    const srcSql = `INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb) ON CONFLICT DO NOTHING`;
    const pageSql = `
      INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter)
        VALUES ($1, $2, 'person', 't', 'b', '', '{}'::jsonb)
        ON CONFLICT (source_id, slug) DO NOTHING
    `;
    for (const eng of [pgEngine, pgliteEngine]) {
      await eng.executeRaw(srcSql, ['orphan-src-a']);
      await eng.executeRaw(srcSql, ['orphan-src-b']);
      await eng.executeRaw(pageSql, ['orphan-src-a', 'people/op-orphan-a']);
      await eng.executeRaw(pageSql, ['orphan-src-a', 'people/op-target-a']);
      await eng.executeRaw(pageSql, ['orphan-src-b', 'people/op-linker-b']);
      // Cross-source inbound: src-b page → src-a target (A2).
      await eng.addLink(
        'people/op-linker-b', 'people/op-target-a', '', 'mentions', 'markdown',
        undefined, undefined, { fromSourceId: 'orphan-src-b', toSourceId: 'orphan-src-a' },
      );
    }

    const scoped = async (eng: BrainEngine, opts: { sourceId?: string; sourceIds?: string[] }) =>
      (await eng.findOrphanPages(opts)).map(r => r.slug).filter(s => s.startsWith('people/op-')).sort();

    // Scalar scope to src-a: op-orphan-a is an orphan; op-target-a is saved
    // by the cross-source inbound (A2). Parity on both engines.
    const pgA = await scoped(pgEngine, { sourceId: 'orphan-src-a' });
    const pgliteA = await scoped(pgliteEngine, { sourceId: 'orphan-src-a' });
    expect(pgA).toEqual(['people/op-orphan-a']);
    expect(pgliteA).toEqual(pgA);

    // Scalar scope to src-b.
    const pgB = await scoped(pgEngine, { sourceId: 'orphan-src-b' });
    const pgliteB = await scoped(pgliteEngine, { sourceId: 'orphan-src-b' });
    expect(pgB).toEqual(['people/op-linker-b']);
    expect(pgliteB).toEqual(pgB);

    // Federated array scope (= ANY binding) → union.
    const pgFed = await scoped(pgEngine, { sourceIds: ['orphan-src-a', 'orphan-src-b'] });
    const pgliteFed = await scoped(pgliteEngine, { sourceIds: ['orphan-src-a', 'orphan-src-b'] });
    expect(pgFed).toEqual(['people/op-linker-b', 'people/op-orphan-a']);
    expect(pgliteFed).toEqual(pgFed);
  });

  // v0.42.7 (#1696): stale-page extraction watermark parity. Isolated under a
  // dedicated source so other tests' mutations don't perturb the counts.
  test('stale-page extraction methods: Postgres ↔ PGLite parity', async () => {
    const SRC = 'stale-parity';
    const VER = '2026-05-31T00:00:00Z';
    for (const eng of [pgEngine, pgliteEngine]) {
      await eng.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, 'Stale Parity', '{}'::jsonb) ON CONFLICT DO NOTHING`, [SRC]);
      await eng.executeRaw(
        `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter, content_hash, created_at, updated_at)
         SELECT 'sp/' || g, $1, 'concept', 'SP' || g, 'body ' || g, '', '{}'::jsonb, 'sph' || g, now(), now()
           FROM generate_series(1, 3) g`,
        [SRC],
      );
    }

    // NULL arm: all 3 stale on both engines.
    expect(await pgEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(3);
    expect(await pgliteEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(3);

    // listStalePagesForExtraction: same slugs + content columns populated.
    const pgList = (await pgEngine.listStalePagesForExtraction({ batchSize: 10, sourceId: SRC })).map(r => r.slug).sort();
    const plList = (await pgliteEngine.listStalePagesForExtraction({ batchSize: 10, sourceId: SRC })).map(r => r.slug).sort();
    expect(pgList).toEqual(['sp/1', 'sp/2', 'sp/3']);
    expect(plList).toEqual(pgList);
    const pgRow = (await pgEngine.listStalePagesForExtraction({ batchSize: 1, sourceId: SRC }))[0];
    expect(pgRow.compiled_truth).toBeTruthy();
    expect(pgRow.updated_at).toBeInstanceOf(Date);

    // markPagesExtractedBatch: stamp one → count drops to 2 on both.
    const stampAt = new Date().toISOString();
    await pgEngine.markPagesExtractedBatch([{ slug: 'sp/1', source_id: SRC }], stampAt);
    await pgliteEngine.markPagesExtractedBatch([{ slug: 'sp/1', source_id: SRC }], stampAt);
    expect(await pgEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(2);
    expect(await pgliteEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(2);

    // version arm: stamp sp/2 old + set updated_at old (isolate version arm) →
    // flagged only when versionTs is passed. Parity on both engines.
    for (const eng of [pgEngine, pgliteEngine]) {
      await eng.markPagesExtractedBatch([{ slug: 'sp/2', source_id: SRC }], '2000-01-01T00:00:00Z');
      await eng.executeRaw(`UPDATE pages SET updated_at = '2000-01-01T00:00:00Z' WHERE slug = 'sp/2' AND source_id = $1`, [SRC]);
    }
    // Without versionTs: sp/2 not stale (stamp == updated, not NULL). sp/3 still NULL-stale.
    expect(await pgEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(1);
    expect(await pgliteEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(1);
    // With versionTs: sp/2's old stamp (< VER) re-flags it → 2 stale.
    expect(await pgEngine.countStalePagesForExtraction({ sourceId: SRC, versionTs: VER })).toBe(2);
    expect(await pgliteEngine.countStalePagesForExtraction({ sourceId: SRC, versionTs: VER })).toBe(2);

    // edited-since arm: stamp sp/1 in the recent past, updated_at slightly after →
    // re-flagged on both engines (updated_at > links_extracted_at).
    for (const eng of [pgEngine, pgliteEngine]) {
      await eng.executeRaw(
        `UPDATE pages SET links_extracted_at = now() - interval '2 hours', updated_at = now() - interval '1 hour' WHERE slug = 'sp/1' AND source_id = $1`,
        [SRC],
      );
    }
    expect(await pgEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(2); // sp/1 (edited) + sp/3 (NULL)
    expect(await pgliteEngine.countStalePagesForExtraction({ sourceId: SRC })).toBe(2);
  });

  test('v0.41.39 listEnrichCandidates parity (thin filter + source-aware inbound + order)', async () => {
    const stub = 'Stub page.';
    const pageSql = `
      INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter)
        VALUES ('default', $1, $2, $3, $4, '', '{}'::jsonb)
        ON CONFLICT (source_id, slug) DO NOTHING
    `;
    for (const eng of [pgEngine, pgliteEngine]) {
      // Two thin people (ec-alice ← 2 inbound, ec-bob ← 1), one thin company
      // (ec-widget ← 0), one long page (must be excluded by the thin filter).
      await eng.executeRaw(pageSql, ['ep/ec-alice', 'person', 'EC Alice', stub]);
      await eng.executeRaw(pageSql, ['ep/ec-bob', 'person', 'EC Bob', stub]);
      await eng.executeRaw(pageSql, ['companies/ec-widget', 'company', 'EC Widget', stub]);
      await eng.executeRaw(pageSql, ['ep/ec-long', 'person', 'EC Long', 'x'.repeat(900)]);
      // Linker pages + inbound links (link_source NULL → counted).
      await eng.executeRaw(pageSql, ['ep/ec-l1', 'note', 'L1', 'links']);
      await eng.executeRaw(pageSql, ['ep/ec-l2', 'note', 'L2', 'links']);
      await eng.executeRaw(pageSql, ['ep/ec-l3', 'note', 'L3', 'links']);
      await eng.addLink('ep/ec-l1', 'ep/ec-alice', 'ctx a1');
      await eng.addLink('ep/ec-l2', 'ep/ec-alice', 'ctx a2');
      await eng.addLink('ep/ec-l3', 'ep/ec-bob', 'ctx b1');
    }

    const run = async (eng: BrainEngine) =>
      (await eng.listEnrichCandidates({
        types: ['person', 'company'],
        thinThreshold: 400,
        order: 'inbound-links',
        limit: 10,
        sourceId: 'default',
      })).filter((c) => c.slug.startsWith('ep/') || c.slug === 'companies/ec-widget');

    const pg = await run(pgEngine);
    const pglite = await run(pgliteEngine);

    const shape = (rows: typeof pg) => rows.map((r) => `${r.slug}:${r.inbound_count}:${r.body_len}`);
    expect(shape(pg)).toEqual(shape(pglite));

    // Concrete contract: long page excluded; ordering alice(2) > bob(1) > widget(0).
    const slugs = pg.map((r) => r.slug);
    expect(slugs).not.toContain('ep/ec-long');
    expect(slugs.indexOf('ep/ec-alice')).toBeLessThan(slugs.indexOf('ep/ec-bob'));
    expect(slugs.indexOf('ep/ec-bob')).toBeLessThan(slugs.indexOf('companies/ec-widget'));
    expect(pg.find((r) => r.slug === 'ep/ec-alice')!.inbound_count).toBe(2);
  });
});

// ── relationalFanout parity (v0.43) ─────────────────────────────────────
async function seedRelational(eng: BrainEngine) {
  const pages: Array<[string, 'company' | 'person']> = [
    ['companies/ep-widget', 'company'],
    ['companies/ep-other', 'company'],
    ['people/ep-inv-a', 'person'],
    ['people/ep-inv-b', 'person'],
    ['people/ep-emp-c', 'person'],
    ['people/ep-mentioner', 'person'],
  ];
  for (const [slug, type] of pages) {
    await eng.putPage(slug, { type, title: slug, compiled_truth: `${slug} body`, timeline: '' });
  }
  await eng.upsertChunks('people/ep-inv-b', [{
    chunk_index: 0, chunk_text: 'b', chunk_source: 'compiled_truth',
    embedding: basisEmbedding(2), token_count: 1,
  }] satisfies ChunkInput[]);
  await eng.addLink('people/ep-inv-a', 'companies/ep-widget', '', 'invested_in', 'manual');
  await eng.addLink('people/ep-inv-b', 'companies/ep-widget', '', 'invested_in', 'manual');
  await eng.addLink('people/ep-emp-c', 'companies/ep-widget', '', 'works_at', 'manual');
  await eng.addLink('people/ep-mentioner', 'companies/ep-widget', '', 'mentions', 'mentions');
  await eng.addLink('people/ep-inv-a', 'companies/ep-other', '', 'invested_in', 'manual');
}

describeBoth('Engine parity — relationalFanout', () => {
  let pgEngine: BrainEngine;
  let pgliteEngine: PGLiteEngine;

  beforeAll(async () => {
    pgEngine = await setupDB();
    await seedRelational(pgEngine);
    pgliteEngine = new PGLiteEngine();
    await pgliteEngine.connect({});
    await pgliteEngine.initSchema();
    await seedRelational(pgliteEngine);
  }, 90_000);

  afterAll(async () => {
    await pgliteEngine.disconnect();
    await teardownDB();
  }, 30_000);

  const shape = (rows: Awaited<ReturnType<BrainEngine['relationalFanout']>>) =>
    // canonical_chunk_id is a serial id — its absolute value diverges between a
    // fresh PGLite engine and a shared Postgres DB whose content_chunks sequence
    // advanced earlier (setupDB TRUNCATEs without RESTART IDENTITY). Compare its
    // PRESENCE, not the exact id, so the parity check verifies graph structure +
    // canonical-chunk resolution without depending on cross-engine sequence state.
    rows.map(r => `${r.source_id}:${r.slug}:${r.hop}:${r.edge_count}:${r.via_link_types.join(',')}:${r.path.join('>')}:${r.canonical_chunk_id != null ? 'set' : 'null'}`);

  test('typed-edge fan-out is identical across engines', async () => {
    const opts = { direction: 'in' as const, linkTypes: ['invested_in'] };
    const pg = await pgEngine.relationalFanout(['companies/ep-widget'], opts);
    const pglite = await pgliteEngine.relationalFanout(['companies/ep-widget'], opts);
    expect(shape(pg)).toEqual(shape(pglite));
    expect(pg.map(r => r.slug).sort()).toEqual(['people/ep-inv-a', 'people/ep-inv-b']);
  });

  test('type-agnostic + mentions-exclusion identical across engines', async () => {
    const pg = await pgEngine.relationalFanout(['companies/ep-widget'], { direction: 'in' });
    const pglite = await pgliteEngine.relationalFanout(['companies/ep-widget'], { direction: 'in' });
    expect(shape(pg)).toEqual(shape(pglite));
    expect(pg.map(r => r.slug)).not.toContain('people/ep-mentioner');
  });

  test('connects (multi-seed, both) identical across engines', async () => {
    const seeds = ['companies/ep-widget', 'companies/ep-other'];
    const pg = await pgEngine.relationalFanout(seeds, { direction: 'both' });
    const pglite = await pgliteEngine.relationalFanout(seeds, { direction: 'both' });
    expect(shape(pg)).toEqual(shape(pglite));
  });
});

// #2200 — federated sourceIds[] on the secondary-fetch reads must behave
// identically on both engines (a drift would mean a federated MCP client sees
// different tags/links/timeline after `gbrain migrate --to supabase`).
async function seedFederated(eng: BrainEngine) {
  await eng.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('beta', 'beta', '/tmp/beta') ON CONFLICT (id) DO NOTHING`);
  await eng.putPage('fed/doc', { type: 'note', title: 'Fed doc', compiled_truth: 'b', timeline: '' }, { sourceId: 'beta' });
  await eng.putPage('fed/target', { type: 'note', title: 'Fed target', compiled_truth: 'b', timeline: '' }, { sourceId: 'beta' });
  await eng.putPage('fed/doc', { type: 'note', title: 'Default decoy', compiled_truth: 'd', timeline: '' }, { sourceId: 'default' });
  await eng.putPage('fed/outside', { type: 'note', title: 'Outside', compiled_truth: 'd', timeline: '' }, { sourceId: 'default' });
  await eng.addTag('fed/doc', 'beta-tag', { sourceId: 'beta' });
  await eng.addTag('fed/doc', 'default-decoy-tag', { sourceId: 'default' });
  await eng.addLink('fed/doc', 'fed/target', 'in', 'cites', 'markdown', undefined, undefined, { fromSourceId: 'beta', toSourceId: 'beta' });
  await eng.addLink('fed/doc', 'fed/outside', 'leak', 'cites', 'markdown', undefined, undefined, { fromSourceId: 'beta', toSourceId: 'default' });
  await eng.addLink('fed/target', 'fed/doc', 'inback', 'cites', 'markdown', undefined, undefined, { fromSourceId: 'beta', toSourceId: 'beta' });
  await eng.addLink('fed/outside', 'fed/doc', 'leakback', 'cites', 'markdown', undefined, undefined, { fromSourceId: 'default', toSourceId: 'beta' });
  // F1: in-grant edge authored by an out-of-grant origin — origin_slug must null out.
  await eng.addLink('fed/doc', 'fed/target', 'originleak', 'mentions', 'frontmatter', 'fed/outside', 'related', { fromSourceId: 'beta', toSourceId: 'beta', originSourceId: 'default' });
  await eng.addTimelineEntry('fed/doc', { date: '2026-02-02', source: 't', summary: 'fed event', detail: 'd' }, { sourceId: 'beta' });
  // Second-dated entry so the after/before fragment paths (D5A Postgres refactor) are exercised.
  await eng.addTimelineEntry('fed/doc', { date: '2026-08-08', source: 't', summary: 'late event', detail: 'd' }, { sourceId: 'beta' });
}

describeBoth('Engine parity — federated sourceIds[] secondary reads (#2200)', () => {
  let pgEngine: BrainEngine;
  let pgliteEngine: PGLiteEngine;
  const grant = { sourceIds: ['beta'] };

  beforeAll(async () => {
    pgEngine = await setupDB();
    await seedFederated(pgEngine);
    pgliteEngine = new PGLiteEngine();
    await pgliteEngine.connect({});
    await pgliteEngine.initSchema();
    await seedFederated(pgliteEngine);
  }, 90_000);

  afterAll(async () => {
    await pgliteEngine.disconnect();
    await teardownDB();
  }, 30_000);

  test('getTags identical under sourceIds[]', async () => {
    const pg = (await pgEngine.getTags('fed/doc', grant)).sort();
    const pglite = (await pgliteEngine.getTags('fed/doc', grant)).sort();
    expect(pg).toEqual(pglite);
    expect(pg).toEqual(['beta-tag']); // default decoy excluded
  });

  test('getLinks identical under sourceIds[] (all three endpoints scoped)', async () => {
    const pg = (await pgEngine.getLinks('fed/doc', grant)).map(l => l.to_slug).sort();
    const pglite = (await pgliteEngine.getLinks('fed/doc', grant)).map(l => l.to_slug).sort();
    expect(pg).toEqual(pglite);
    expect([...new Set(pg)]).toEqual(['fed/target']); // far-endpoint 'fed/outside' excluded
    // F1: origin_slug nulled identically on both engines when origin is out-of-grant.
    const pgOrigins = (await pgEngine.getLinks('fed/doc', grant)).map(l => l.origin_slug ?? null);
    const pgliteOrigins = (await pgliteEngine.getLinks('fed/doc', grant)).map(l => l.origin_slug ?? null);
    expect(pgOrigins.sort()).toEqual(pgliteOrigins.sort());
    expect(pgOrigins).not.toContain('fed/outside');
  });

  test('getBacklinks identical under sourceIds[] (both endpoints scoped)', async () => {
    const pg = (await pgEngine.getBacklinks('fed/doc', grant)).map(l => l.from_slug).sort();
    const pglite = (await pgliteEngine.getBacklinks('fed/doc', grant)).map(l => l.from_slug).sort();
    expect(pg).toEqual(pglite);
    expect(pg).toEqual(['fed/target']);
  });

  test('getTimeline identical under sourceIds[]', async () => {
    const pg = (await pgEngine.getTimeline('fed/doc', grant)).map(e => e.summary).sort();
    const pglite = (await pgliteEngine.getTimeline('fed/doc', grant)).map(e => e.summary).sort();
    expect(pg).toEqual(pglite);
    expect(pg).toEqual(['fed event', 'late event']);
  });

  // Pins the D5A Postgres fragment refactor: after/before/both window paths must
  // match PGLite under a federated grant (the 8-branch→composed-WHERE rewrite).
  test('getTimeline date-window fragments identical across engines (D5A regression guard)', async () => {
    for (const win of [{ after: '2026-05-01' }, { before: '2026-05-01' }, { after: '2026-01-01', before: '2026-12-31' }]) {
      const opts = { ...grant, ...win };
      const pg = (await pgEngine.getTimeline('fed/doc', opts)).map(e => e.summary).sort();
      const pglite = (await pgliteEngine.getTimeline('fed/doc', opts)).map(e => e.summary).sort();
      expect(pg).toEqual(pglite);
    }
  });
});
describeBoth('Engine parity — source-aware policy health', () => {
  const policy = compileHealthPolicy([
    {
      source_id: 'source-a',
      manifest: {
        page_types: [
          { name: 'concept', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: false } },
          { name: 'note', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: false } },
          { name: 'meeting', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: true } },
          { name: 'excluded-note', health_policy: { role: 'excluded', link_expected: false, timeline_expected: false } },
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

  let pg: BrainEngine;
  let lite: PGLiteEngine;

  async function page(engine: BrainEngine, slug: string, sourceId: string, type: string) {
    await engine.putPage(
      slug,
      { type: type as any, title: slug, compiled_truth: 'synthetic', timeline: '' },
      { sourceId },
    );
  }

  async function chunk(engine: BrainEngine, slug: string, sourceId: string) {
    await engine.upsertChunks(
      slug,
      [{ chunk_index: 0, chunk_text: 'synthetic evidence', chunk_source: 'compiled_truth' }],
      { sourceId },
    );
  }

  async function embeddedChunk(engine: BrainEngine, slug: string, sourceId: string) {
    await chunk(engine, slug, sourceId);
    await engine.executeRaw(
      `UPDATE content_chunks c
          SET embedded_at = NOW()
         FROM pages p
        WHERE p.id = c.page_id AND p.source_id = $1 AND p.slug = $2`,
      [sourceId, slug],
    );
  }

  async function link(
    engine: BrainEngine,
    from: string,
    to: string,
    fromSourceId = 'source-a',
    toSourceId = 'source-a',
  ) {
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

  async function seedBoth(seed: (engine: BrainEngine) => Promise<void>) {
    for (const engine of [pg, lite]) {
      await seed(engine);
    }
  }

  function health(
    fields: Omit<PolicyAwareHealth, 'policy_metadata'>,
  ): PolicyAwareHealth {
    return { ...fields, policy_metadata: policy.metadata };
  }

  async function expectPolicyHealth(
    expected: PolicyAwareHealth,
    scope?: { sourceId?: string; sourceIds?: string[] },
  ) {
    const [postgres, pglite] = await Promise.all([
      pg.getPolicyAwareHealth({ policy, scope }),
      lite.getPolicyAwareHealth({ policy, scope }),
    ]);

    expect(postgres).toEqual(pglite);
    expect(postgres).toEqual(expected);
  }

  beforeAll(async () => {
    pg = await setupDB();
    lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
  }, 90_000);

  beforeEach(async () => {
    await pg.executeRaw('TRUNCATE pages CASCADE');
    await resetPgliteState(lite);
    await seedBoth(async engine => {
      await engine.executeRaw(
        `INSERT INTO sources (id, name)
         VALUES ('source-a', 'source-a'), ('source-b', 'source-b')
         ON CONFLICT (id) DO NOTHING`,
      );
    });
  });

  afterAll(async () => {
    await lite.disconnect();
    await teardownDB();
  }, 30_000);

  test('empty graph returns complete zero-universe parity', async () => {
    await expectPolicyHealth(health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 0, source_pages: 0, excluded_pages: 0 },
      knowledge_link_expected_pages: 0,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 0,
      knowledge_island_pages: 0,
      source_no_inbound_pages: 0,
      source_island_pages: 0,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 1,
      knowledge_timeline_coverage: 1,
      knowledge_brain_score: 100,
      knowledge_embed_coverage_score: 35,
      knowledge_link_density_score: 25,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 15,
      knowledge_no_dead_links_score: 10,
    }));
  });

  test('source-only embedded pages do not earn knowledge embedding points', async () => {
    await seedBoth(async engine => {
      await page(engine, 'k/index', 'source-a', 'concept');
      await page(engine, 'k/linked', 'source-a', 'concept');
      await link(engine, 'k/index', 'k/linked');
      for (const slug of ['sources/a', 'sources/b', 'sources/c', 'sources/d']) {
        await page(engine, slug, 'source-b', 'note');
        await embeddedChunk(engine, slug, 'source-b');
      }
    });

    await expectPolicyHealth(health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 2, source_pages: 4, excluded_pages: 0 },
      knowledge_link_expected_pages: 2,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 1,
      knowledge_island_pages: 0,
      source_no_inbound_pages: 4,
      source_island_pages: 4,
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
    }));
  });

  test('source-light live-link graph reaches full knowledge score while source island stays informational', async () => {
    await seedBoth(async engine => {
      for (const slug of ['k/a', 'k/b', 'k/c', 'k/d']) {
        await page(engine, slug, 'source-a', 'concept');
        await embeddedChunk(engine, slug, 'source-a');
      }
      await page(engine, 'sources/only', 'source-b', 'note');
      await embeddedChunk(engine, 'sources/only', 'source-b');
      await link(engine, 'k/a', 'k/b');
      await link(engine, 'k/a', 'k/c');
      await link(engine, 'k/a', 'k/d');
      await link(engine, 'k/d', 'k/a');
    });

    await expectPolicyHealth(health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 4, source_pages: 1, excluded_pages: 0 },
      knowledge_link_expected_pages: 4,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 0,
      knowledge_island_pages: 0,
      source_no_inbound_pages: 1,
      source_island_pages: 1,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 1,
      knowledge_timeline_coverage: 1,
      knowledge_brain_score: 100,
      knowledge_embed_coverage_score: 35,
      knowledge_link_density_score: 25,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 15,
      knowledge_no_dead_links_score: 10,
    }));
  });

  test('soft-deleted candidates and endpoints use only live graph predicates in both engines', async () => {
    await seedBoth(async engine => {
      await page(engine, 'k/deleted-source', 'source-a', 'concept');
      await page(engine, 'k/target', 'source-a', 'concept');
      await page(engine, 'k/outbound', 'source-a', 'concept');
      await page(engine, 'sources/deleted-target', 'source-b', 'note');
      await link(engine, 'k/deleted-source', 'k/target');
      await link(engine, 'k/outbound', 'sources/deleted-target', 'source-a', 'source-b');
      await engine.executeRaw(
        `UPDATE pages
            SET deleted_at = NOW()
          WHERE (source_id = 'source-a' AND slug = 'k/deleted-source')
             OR (source_id = 'source-b' AND slug = 'sources/deleted-target')`,
      );
    });

    await expectPolicyHealth(health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 2, source_pages: 0, excluded_pages: 0 },
      knowledge_link_expected_pages: 2,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 2,
      knowledge_island_pages: 2,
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
    }));
  });

  test('timeline coverage includes only timeline-expected live knowledge pages in both engines', async () => {
    await seedBoth(async engine => {
      await page(engine, 'meetings/one', 'source-a', 'meeting');
      await page(engine, 'meetings/two', 'source-a', 'meeting');
      await page(engine, 'sources/timeline', 'source-b', 'note');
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
    });

    await expectPolicyHealth(health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 2, source_pages: 1, excluded_pages: 0 },
      knowledge_link_expected_pages: 2,
      knowledge_timeline_expected_pages: 2,
      knowledge_no_inbound_pages: 2,
      knowledge_island_pages: 2,
      source_no_inbound_pages: 1,
      source_island_pages: 1,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 0,
      knowledge_timeline_coverage: 0.5,
      knowledge_brain_score: 18,
      knowledge_embed_coverage_score: 0,
      knowledge_link_density_score: 0,
      knowledge_timeline_coverage_score: 8,
      knowledge_no_islands_score: 0,
      knowledge_no_dead_links_score: 10,
    }));
  });

  test('canonical policy health scope normalizes scalar, federated, fallback, and unscoped reads in both engines', async () => {
    await seedBoth(async engine => {
      await page(engine, 'shared/note', 'source-a', 'note');
      await page(engine, 'shared/note', 'source-b', 'note');
    });

    const sourceA = health({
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
    const sourceB = health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 0, source_pages: 1, excluded_pages: 0 },
      knowledge_link_expected_pages: 0,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 0,
      knowledge_island_pages: 0,
      source_no_inbound_pages: 1,
      source_island_pages: 1,
      excluded_no_inbound_pages: 0,
      excluded_island_pages: 0,
      knowledge_link_density: 1,
      knowledge_timeline_coverage: 1,
      knowledge_brain_score: 100,
      knowledge_embed_coverage_score: 35,
      knowledge_link_density_score: 25,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 15,
      knowledge_no_dead_links_score: 10,
    });
    const unscoped = health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 1, source_pages: 1, excluded_pages: 0 },
      knowledge_link_expected_pages: 1,
      knowledge_timeline_expected_pages: 0,
      knowledge_no_inbound_pages: 1,
      knowledge_island_pages: 1,
      source_no_inbound_pages: 1,
      source_island_pages: 1,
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

    await expectPolicyHealth(sourceA, { sourceId: 'source-a' });
    await expectPolicyHealth(sourceA, { sourceIds: ['source-a'] });
    await expectPolicyHealth(sourceB, { sourceId: 'source-b' });
    await expectPolicyHealth(sourceB, { sourceIds: ['source-b'] });
    await expectPolicyHealth(sourceB, {
      sourceId: 'source-a',
      sourceIds: ['source-b', '', 'source-b'],
    });
    await expectPolicyHealth(sourceA, { sourceId: 'source-a', sourceIds: [] });
    await expectPolicyHealth(sourceA, { sourceId: 'source-a', sourceIds: [''] });
    await expectPolicyHealth(unscoped, { sourceId: '', sourceIds: [''] });
  });
  test('scoped dead links do not reveal whether a foreign target exists in either engine', async () => {
    await seedBoth(async engine => {
      await page(engine, 'k/sender', 'source-a', 'concept');
      await page(engine, 'foreign/target', 'source-b', 'concept');
      await link(engine, 'k/sender', 'foreign/target', 'source-a', 'source-b');
    });

    const scoped = health({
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
      knowledge_brain_score: 15,
      knowledge_embed_coverage_score: 0,
      knowledge_link_density_score: 0,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 0,
      knowledge_no_dead_links_score: 0,
    });
    const unscoped = health({
      knowledge_metric_version: 1,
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

    await expectPolicyHealth(scoped, { sourceId: 'source-a' });
    await expectPolicyHealth(unscoped);

    await seedBoth(async engine => {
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
    });

    await expectPolicyHealth(scoped, { sourceId: 'source-a' });
  });
  test('scoped knowledge scoring treats out-of-scope and absent targets as unresolved within the visible graph', async () => {
    await seedBoth(async engine => {
      await page(engine, 'k/a', 'source-a', 'concept');
      await page(engine, 'k/b', 'source-a', 'concept');
      await page(engine, 'sources/local', 'source-a', 'source');
      await page(engine, 'excluded/local', 'source-a', 'excluded-note');
      await page(engine, 'k/deleted', 'source-a', 'concept');
      await page(engine, 'foreign/k', 'source-b', 'concept');

      await embeddedChunk(engine, 'k/a', 'source-a');
      await embeddedChunk(engine, 'k/b', 'source-a');
      for (const [slug, sourceId] of [
        ['sources/local', 'source-a'],
        ['excluded/local', 'source-a'],
        ['k/deleted', 'source-a'],
        ['foreign/k', 'source-b'],
      ] as const) {
        await chunk(engine, slug, sourceId);
      }

      await link(engine, 'k/a', 'k/b');
      await link(engine, 'k/a', 'sources/local');
      await link(engine, 'k/a', 'excluded/local');
      await link(engine, 'k/a', 'foreign/k', 'source-a', 'source-b');
      await link(engine, 'sources/local', 'k/a');
      await link(engine, 'excluded/local', 'k/a');
      await link(engine, 'k/deleted', 'k/a');
      await link(engine, 'foreign/k', 'k/a', 'source-b', 'source-a');
      await engine.executeRaw(
        `UPDATE pages
            SET deleted_at = NOW()
          WHERE source_id = 'source-a' AND slug = 'k/deleted'`,
      );
      await engine.executeRaw('ALTER TABLE links DROP CONSTRAINT IF EXISTS links_to_page_id_fkey');
      await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id)
         SELECT id, -1
           FROM pages
          WHERE source_id = 'source-a' AND slug = 'k/a'`,
      );
    });

    await expectPolicyHealth(health({
      knowledge_metric_version: 1,
      live_role_counts: { knowledge_pages: 2, source_pages: 1, excluded_pages: 1 },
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
      knowledge_brain_score: 78,
      knowledge_embed_coverage_score: 35,
      knowledge_link_density_score: 13,
      knowledge_timeline_coverage_score: 15,
      knowledge_no_islands_score: 15,
      knowledge_no_dead_links_score: 0,
    }), { sourceId: 'source-a' });
  });
});
describeBoth('Engine parity — legacy getHealth canonical scope', () => {
  let pg: BrainEngine;
  let lite: PGLiteEngine;

  async function addLink(
    engine: BrainEngine,
    from: string,
    to: string,
    fromSourceId: string,
    toSourceId: string,
  ) {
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

  async function addChunk(
    engine: BrainEngine,
    slug: string,
    sourceId: string,
    embedded: boolean,
  ) {
    await engine.upsertChunks(
      slug,
      [{ chunk_index: 0, chunk_text: `${slug} evidence`, chunk_source: 'compiled_truth' }],
      { sourceId },
    );
    if (embedded) {
      await engine.executeRaw(
        `UPDATE content_chunks c
            SET embedded_at = NOW()
           FROM pages p
          WHERE p.id = c.page_id AND p.source_id = $1 AND p.slug = $2`,
        [sourceId, slug],
      );
    }
  }

  async function seedLegacyHealth(engine: BrainEngine) {
    await engine.executeRaw(
      `INSERT INTO sources (id, name)
       VALUES ('alpha', 'alpha'), ('beta', 'beta')
       ON CONFLICT (id) DO NOTHING`,
    );
    for (const [slug, type, sourceId] of [
      ['people/alpha', 'person', 'alpha'],
      ['companies/alpha', 'company', 'alpha'],
      ['notes/alpha', 'note', 'alpha'],
      ['notes/alpha-2', 'note', 'alpha'],
      ['people/beta', 'person', 'beta'],
      ['companies/beta', 'company', 'beta'],
      ['notes/beta', 'note', 'beta'],
    ] as const) {
      await engine.putPage(
        slug,
        { type, title: slug, compiled_truth: 'legacy health parity', timeline: '' },
        { sourceId },
      );
    }

    await addChunk(engine, 'people/alpha', 'alpha', true);
    await addChunk(engine, 'companies/alpha', 'alpha', false);
    await addChunk(engine, 'people/beta', 'beta', false);
    await addChunk(engine, 'companies/beta', 'beta', true);

    await addLink(engine, 'people/alpha', 'companies/alpha', 'alpha', 'alpha');
    await addLink(engine, 'companies/alpha', 'people/alpha', 'alpha', 'alpha');
    await addLink(engine, 'notes/alpha', 'people/alpha', 'alpha', 'alpha');
    await addLink(engine, 'notes/alpha', 'companies/alpha', 'alpha', 'alpha');
    await addLink(engine, 'notes/alpha-2', 'people/alpha', 'alpha', 'alpha');
    await addLink(engine, 'people/alpha', 'people/beta', 'alpha', 'beta');
    await addLink(engine, 'people/beta', 'companies/beta', 'beta', 'beta');
    await addLink(engine, 'companies/beta', 'people/beta', 'beta', 'beta');
    await addLink(engine, 'notes/beta', 'people/beta', 'beta', 'beta');

    await engine.executeRaw('ALTER TABLE links DROP CONSTRAINT IF EXISTS links_to_page_id_fkey');
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id)
       SELECT id, -1 FROM pages WHERE source_id = 'alpha' AND slug = 'people/alpha'`,
    );
    await engine.addTimelineEntry(
      'people/alpha',
      { date: '2026-01-01', summary: 'alpha timeline' },
      { sourceId: 'alpha' },
    );
    await engine.addTimelineEntry(
      'people/beta',
      { date: '2026-01-02', summary: 'beta timeline' },
      { sourceId: 'beta' },
    );
    await engine.executeRaw(`UPDATE pages SET updated_at = NOW() + INTERVAL '1 minute'`);
  }

  async function expectLegacyHealth(
    expected: BrainHealth,
    opts?: { sourceId?: string; sourceIds?: string[] },
  ) {
    const [postgres, pglite] = await Promise.all([
      pg.getHealth(opts),
      lite.getHealth(opts),
    ]);
    expect(postgres).toEqual(pglite);
    expect(postgres).toEqual(expected);
  }

  beforeAll(async () => {
    pg = await setupDB();
    lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
  }, 90_000);

  beforeEach(async () => {
    await pg.executeRaw('TRUNCATE pages CASCADE');
    await resetPgliteState(lite);
    await seedLegacyHealth(pg);
    await seedLegacyHealth(lite);
  });

  afterAll(async () => {
    await lite.disconnect();
    await teardownDB();
  }, 30_000);

  test('compares complete unscoped, scalar, federated, empty-fallback, and unscoped-empty legacy health outputs', async () => {
    const unscoped: BrainHealth = {
      page_count: 7,
      embed_coverage: 0.5,
      stale_pages: 0,
      orphan_pages: 0,
      missing_embeddings: 2,
      brain_score: 71,
      dead_links: 1,
      link_coverage: 1,
      timeline_coverage: 0.5,
      most_connected: [
        { slug: 'people/alpha', link_count: 6 },
        { slug: 'people/beta', link_count: 4 },
        { slug: 'companies/alpha', link_count: 3 },
        { slug: 'companies/beta', link_count: 2 },
      ],
      embed_coverage_score: 18,
      link_density_score: 25,
      timeline_coverage_score: 4,
      no_orphans_score: 15,
      no_dead_links_score: 9,
    };
    const scalar: BrainHealth = {
      page_count: 4,
      embed_coverage: 0.5,
      stale_pages: 0,
      orphan_pages: 0,
      missing_embeddings: 1,
      brain_score: 67,
      dead_links: 2,
      link_coverage: 1,
      timeline_coverage: 0.5,
      most_connected: [
        { slug: 'people/alpha', link_count: 4 },
        { slug: 'companies/alpha', link_count: 3 },
      ],
      embed_coverage_score: 18,
      link_density_score: 25,
      timeline_coverage_score: 4,
      no_orphans_score: 15,
      no_dead_links_score: 5,
    };
    const federated: BrainHealth = {
      page_count: 3,
      embed_coverage: 0.5,
      stale_pages: 0,
      orphan_pages: 0,
      missing_embeddings: 1,
      brain_score: 73,
      dead_links: 0,
      link_coverage: 1,
      timeline_coverage: 0.5,
      most_connected: [
        { slug: 'people/beta', link_count: 3 },
        { slug: 'companies/beta', link_count: 2 },
      ],
      embed_coverage_score: 18,
      link_density_score: 25,
      timeline_coverage_score: 5,
      no_orphans_score: 15,
      no_dead_links_score: 10,
    };

    await expectLegacyHealth(unscoped);
    await expectLegacyHealth(scalar, { sourceId: 'alpha' });
    await expectLegacyHealth(federated, {
      sourceId: 'alpha',
      sourceIds: ['beta', '', 'beta'],
    });
    await expectLegacyHealth(scalar, { sourceId: 'alpha', sourceIds: [] });
    await expectLegacyHealth(scalar, { sourceId: 'alpha', sourceIds: [''] });
    await expectLegacyHealth(unscoped, { sourceId: '', sourceIds: [''] });
  });
});

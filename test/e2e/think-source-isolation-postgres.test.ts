import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';
import {
  __withThinkOperationDepsForTests,
  operationsByName,
  type OperationContext,
} from '../../src/core/operations.ts';
import type { ThinkLLMClient, ThinkResult } from '../../src/core/think/index.ts';

const SKIP = !hasDatabase();
const describePg = SKIP ? describe.skip : describe;
const ALLOWED_SOURCE = 'think-allowed';
const DENIED_SOURCE = 'think-denied';
const ANCHOR_SLUG = 'people/think-anchor';
const QUESTION = 'scope retrieval keyword';
const VECTOR_LITERAL = `[1${',0'.repeat(1535)}]`;

type ThinkOperationResult = ThinkResult & {
  saved_slug: string | null;
  evidence_inserted: number;
  remote_persisted_blocked: boolean;
};

function testEmbedding(): Float32Array {
  const embedding = new Float32Array(1536);
  embedding[0] = 1;
  return embedding;
}

function makeContext(sourceId: string, allowedSources?: string[]): OperationContext {
  return {
    engine: getEngine(),
    config: {} as never,
    logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
    dryRun: false,
    remote: true,
    sourceId,
    ...(allowedSources ? {
      auth: {
        token: 'think-source-isolation-test',
        clientId: 'think-source-isolation-test',
        scopes: ['read', 'write'],
        sourceId,
        allowedSources,
      },
    } : {}),
  };
}

async function seedPage(sourceId: string, slug: string, marker: string): Promise<number> {
  const engine = getEngine();
  const chunkText = `${QUESTION} ${marker}`;
  const page = await engine.putPage(slug, {
    type: 'person',
    title: marker,
    compiled_truth: chunkText,
    timeline: '',
    frontmatter: {},
  }, { sourceId });
  await engine.upsertChunks(slug, [{
    chunk_index: 0,
    chunk_text: chunkText,
    chunk_source: 'compiled_truth',
    token_count: 8,
  }], { sourceId });
  return page.id;
}

function makeThinkTestDeps(prompts: string[], answer = 'source-isolation test synthesis') {
  const client: ThinkLLMClient = {
    create: async (params) => {
      const content = params.messages[0]?.content;
      if (typeof content !== 'string') {
        throw new Error('think operation test expected a string user prompt');
      }
      prompts.push(content);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ answer, citations: [], gaps: [] }),
        }],
      } as never;
    },
  };
  return {
    client,
    embedQuestion: async () => testEmbedding(),
  };
}

async function invokeThink(
  sourceId: string,
  allowedSources?: string[],
  answer?: string,
): Promise<{
  result: ThinkOperationResult;
  prompt: string;
}> {
  const prompts: string[] = [];
  const result = await __withThinkOperationDepsForTests(
    makeThinkTestDeps(prompts, answer),
    async () => {
      // Force concurrent callers through an async boundary before the handler
      // reads the scoped dependencies.
      await Promise.resolve();
      return operationsByName.think.handler(
        makeContext(sourceId, allowedSources),
        { question: QUESTION, anchor: ANCHOR_SLUG },
      );
    },
  ) as ThinkOperationResult;
  expect(prompts).toHaveLength(1);
  return { result, prompt: prompts[0]! };
}

function expectAllowedEvidenceOnly(result: ThinkOperationResult, prompt: string): void {
  expect(result.diagnostics.pagesFromHybrid).toBeGreaterThan(0);
  expect(prompt).toContain('PAGE_ALLOWED_CHUNK_MARKER');
  expect(prompt).not.toContain('PAGE_DENIED_CHUNK_MARKER');

  expect(result.diagnostics.takesFromKeyword).toBeGreaterThan(0);
  expect(prompt).toContain('ALLOWED_KEYWORD_TAKE_MARKER');
  expect(prompt).not.toContain('DENIED_KEYWORD_TAKE_MARKER');

  expect(result.diagnostics.takesFromVector).toBeGreaterThan(0);
  expect(prompt).toContain('ALLOWED_VECTOR_TAKE_MARKER');
  expect(prompt).not.toContain('DENIED_VECTOR_TAKE_MARKER');

  expect(result.diagnostics.graphHits).toBeGreaterThanOrEqual(2);
  expect(prompt).toContain('Reachable:');
  expect(prompt).toContain('people/graph-allowed');
  expect(prompt).not.toContain('people/graph-denied');
}

describePg('think operation source isolation on real Postgres', () => {
  beforeAll(async () => {
    await setupDB();
    const engine = getEngine();
    for (const sourceId of [ALLOWED_SOURCE, DENIED_SOURCE]) {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config)
         VALUES ($1, $1, '{}'::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [sourceId],
      );
    }

    const allowedAnchor = await seedPage(ALLOWED_SOURCE, ANCHOR_SLUG, 'PAGE_ALLOWED_CHUNK_MARKER');
    const deniedAnchor = await seedPage(DENIED_SOURCE, ANCHOR_SLUG, 'PAGE_DENIED_CHUNK_MARKER');
    await seedPage(ALLOWED_SOURCE, 'people/graph-allowed', 'GRAPH_ALLOWED_CHUNK_MARKER');
    await seedPage(DENIED_SOURCE, 'people/graph-denied', 'GRAPH_DENIED_CHUNK_MARKER');
    const allowedKeywordPage = await seedPage(ALLOWED_SOURCE, 'people/keyword-allowed', 'KEYWORD_ALLOWED_PAGE_MARKER');
    const deniedKeywordPage = await seedPage(DENIED_SOURCE, 'people/keyword-denied', 'KEYWORD_DENIED_PAGE_MARKER');
    const allowedVectorPage = await seedPage(ALLOWED_SOURCE, 'people/vector-allowed', 'VECTOR_ALLOWED_PAGE_MARKER');
    const deniedVectorPage = await seedPage(DENIED_SOURCE, 'people/vector-denied', 'VECTOR_DENIED_PAGE_MARKER');

    await engine.addTakesBatch([
      {
        page_id: allowedKeywordPage,
        row_num: 1,
        claim: `${QUESTION} ALLOWED_KEYWORD_TAKE_MARKER`,
        kind: 'fact',
        holder: 'world',
        weight: 1,
      },
      {
        page_id: deniedKeywordPage,
        row_num: 1,
        claim: `${QUESTION} DENIED_KEYWORD_TAKE_MARKER`,
        kind: 'fact',
        holder: 'world',
        weight: 1,
      },
      {
        page_id: allowedVectorPage,
        row_num: 1,
        claim: 'ALLOWED_VECTOR_TAKE_MARKER semantic-only evidence',
        kind: 'fact',
        holder: 'world',
        weight: 1,
      },
      {
        page_id: deniedVectorPage,
        row_num: 1,
        claim: 'DENIED_VECTOR_TAKE_MARKER semantic-only evidence',
        kind: 'fact',
        holder: 'world',
        weight: 1,
      },
    ]);
    await engine.executeRaw(
      `UPDATE takes SET embedding = $1::vector WHERE page_id = ANY($2::int[])`,
      [VECTOR_LITERAL, [allowedVectorPage, deniedVectorPage]],
    );

    await engine.addLink(
      ANCHOR_SLUG,
      'people/graph-allowed',
      'allowed source edge',
      'related',
      'manual',
      undefined,
      undefined,
      { fromSourceId: ALLOWED_SOURCE, toSourceId: ALLOWED_SOURCE },
    );
    await engine.addLink(
      ANCHOR_SLUG,
      'people/graph-denied',
      'cross-source denied edge',
      'related',
      'manual',
      undefined,
      undefined,
      { fromSourceId: ALLOWED_SOURCE, toSourceId: DENIED_SOURCE },
    );
    await engine.addLink(
      ANCHOR_SLUG,
      'people/graph-denied',
      'denied source edge',
      'related',
      'manual',
      undefined,
      undefined,
      { fromSourceId: DENIED_SOURCE, toSourceId: DENIED_SOURCE },
    );

    expect(allowedAnchor).not.toBe(deniedAnchor);
  }, 120_000);

  afterAll(async () => {
    await teardownDB();
  });

  test('remote scalar sourceId scopes pages, take retrievers, and graph evidence', async () => {
    const { result, prompt } = await invokeThink(ALLOWED_SOURCE);
    expectAllowedEvidenceOnly(result, prompt);
  }, 60_000);

  test('federated allowedSources takes precedence over a conflicting remote scalar sourceId', async () => {
    const { result, prompt } = await invokeThink(DENIED_SOURCE, [ALLOWED_SOURCE]);
    expectAllowedEvidenceOnly(result, prompt);
  }, 60_000);
  test('test dependencies clear after their callback before an unrelated handler runs', async () => {
    const injectedAnswer = 'SCOPED_THINK_DEP_MARKER';
    const scoped = await invokeThink(ALLOWED_SOURCE, undefined, injectedAnswer);
    expect(scoped.result.answer).toBe(injectedAnswer);

    // An explicit unusable model fails before gather or any provider call. If the
    // completed callback leaked its client, this handler would instead succeed.
    await expect(operationsByName.think.handler(
      makeContext(ALLOWED_SOURCE),
      { question: QUESTION, model: 'bogusprovider:foo' },
    )).rejects.toThrow(/not usable.*unknown_provider/);
  }, 60_000);

  test('simultaneous test-dependency contexts keep distinct clients isolated', async () => {
    const firstAnswer = 'FIRST_ASYNC_CONTEXT_MARKER';
    const secondAnswer = 'SECOND_ASYNC_CONTEXT_MARKER';
    const [first, second] = await Promise.all([
      invokeThink(ALLOWED_SOURCE, undefined, firstAnswer),
      invokeThink(DENIED_SOURCE, [ALLOWED_SOURCE], secondAnswer),
    ]);

    expect(first.result.answer).toBe(firstAnswer);
    expect(second.result.answer).toBe(secondAnswer);
  }, 60_000);
});

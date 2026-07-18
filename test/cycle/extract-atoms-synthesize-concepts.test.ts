// v0.41 T5+T6 — extract_atoms + synthesize_concepts minimal-viable bodies.
//
// Tests the LLM-driven extraction + synthesis paths with a stubbed
// chat function so no real Haiku/Sonnet calls fire in CI. Pins:
//   - extract_atoms parses Haiku JSON output, writes atom-typed pages
//   - parseAtomsResponse tolerates markdown fences + trailing prose
//   - extract_atoms skips invalid atom_type values
//   - extract_atoms budget cap halts mid-run
//   - synthesize_concepts groups atoms by concept frontmatter ref
//   - tier assignment by count (T1 ≥10, T2 ≥5, T3 ≥2)
//   - T1/T2 use LLM narrative; T3 falls back deterministic
//   - dry-run mode counts but doesn't write

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { runPhaseExtractAtoms, parseAtomsResponse } from '../../src/core/cycle/extract-atoms.ts';
import { runPhaseSynthesizeConcepts } from '../../src/core/cycle/synthesize-concepts.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import type { ChatResult, ChatOpts } from '../../src/core/ai/gateway.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

function stubChat(
  text: string,
  opts: {
    input_tokens?: number;
    output_tokens?: number;
    upstreamModelId?: unknown;
    model?: string;
    providerId?: string;
  } = {},
): (o: ChatOpts) => Promise<ChatResult> {
  return async (_o: ChatOpts) => ({
    text,
    blocks: [{ type: 'text', text }],
    stopReason: 'end',
    usage: {
      input_tokens: opts.input_tokens ?? 500,
      output_tokens: opts.output_tokens ?? 200,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    },
    model: opts.model ?? 'anthropic:claude-haiku-4-5',
    providerId: opts.providerId ?? 'anthropic',
    ...(opts.upstreamModelId !== undefined && { upstreamModelId: opts.upstreamModelId }),
  } as ChatResult);
}
function deadlineTimeout(): DOMException {
  return new DOMException('Extract atoms drain deadline exceeded', 'TimeoutError');
}

async function extractReceipts(): Promise<Array<{
  slug: string;
  source_id: string;
  frontmatter: Record<string, unknown>;
  compiled_truth: string;
}>> {
  return engine.executeRaw(
    `SELECT slug, source_id, frontmatter, compiled_truth
       FROM pages
      WHERE type = 'extract_receipt'
      ORDER BY created_at ASC`,
  );
}

describe('v0.41 T5: parseAtomsResponse', () => {
  test('parses well-formed JSON array', () => {
    const raw = `[{"title":"Test","atom_type":"insight","body":"body text"}]`;
    const atoms = parseAtomsResponse(raw);
    expect(atoms.length).toBe(1);
    expect(atoms[0].title).toBe('Test');
    expect(atoms[0].atom_type).toBe('insight');
  });

  test('strips markdown code fences', () => {
    const raw = '```json\n[{"title":"T","atom_type":"quote","body":"b"}]\n```';
    expect(parseAtomsResponse(raw).length).toBe(1);
  });

  test('tolerates trailing prose after JSON', () => {
    const raw = `[{"title":"T","atom_type":"framework","body":"b"}]\n\nThanks!`;
    expect(parseAtomsResponse(raw).length).toBe(1);
  });

  test('rejects atoms with invalid atom_type', () => {
    const raw = `[{"title":"T","atom_type":"made_up_type","body":"b"}]`;
    expect(parseAtomsResponse(raw).length).toBe(0);
  });

  test('rejects atoms missing required fields', () => {
    const raw = `[{"title":"T","atom_type":"insight"}]`; // no body
    expect(parseAtomsResponse(raw).length).toBe(0);
  });

  test('returns [] on garbage input', () => {
    expect(parseAtomsResponse('not json')).toEqual([]);
    expect(parseAtomsResponse('')).toEqual([]);
  });

  test('accepts all 11 declared atom_type values', () => {
    const types = ['insight', 'anecdote', 'quote', 'framework', 'statistic',
                   'story_angle', 'strategy_angle', 'strategy', 'endorsement',
                   'critique', 'collection'];
    for (const t of types) {
      const raw = `[{"title":"x","atom_type":"${t}","body":"b"}]`;
      const atoms = parseAtomsResponse(raw);
      expect(atoms.length).toBe(1);
      expect(atoms[0].atom_type as string).toBe(t);
    }
  });

  test('clamps virality_score to [0, 100]', () => {
    expect(parseAtomsResponse(`[{"title":"a","atom_type":"insight","body":"b","virality_score":150}]`)[0].virality_score).toBeUndefined();
    expect(parseAtomsResponse(`[{"title":"a","atom_type":"insight","body":"b","virality_score":-5}]`)[0].virality_score).toBeUndefined();
    expect(parseAtomsResponse(`[{"title":"a","atom_type":"insight","body":"b","virality_score":75}]`)[0].virality_score).toBe(75);
  });
});

describe('v0.41 T5: runPhaseExtractAtoms via stubbed chat', () => {
  test('no-op when no transcripts AND no pages provided', async () => {
    // v0.41.2.1: _pages:[] suppresses page-discovery so this matches the
    // pre-v0.41.2.1 "transcript-only no-op" path. Reason changed from
    // 'no_transcripts' to 'no_work' to reflect the dual-source design.
    const result = await runPhaseExtractAtoms(engine, { _transcripts: [], _pages: [] });
    expect(result.status).toBe('skipped');
    expect(result.details?.reason).toBe('no_work');
  });
  test('records one terminal no-work receipt with a truthful skipped reason', async () => {
    const result = await runPhaseExtractAtoms(engine, { _transcripts: [], _pages: [] });

    expect(result.status).toBe('skipped');
    const receipts = await extractReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('default');
    expect(receipts[0].frontmatter.total_rows).toBe(0);
    expect(receipts[0].frontmatter.cost_usd).toBe(0);
    expect(receipts[0].frontmatter.model_id).toBeUndefined();
    expect(receipts[0].frontmatter.model_ids).toBeUndefined();
    expect(receipts[0].frontmatter.terminal_status).toBe('skipped');
    expect(receipts[0].frontmatter.terminal_reason).toBe('no_work');
  });
  test('uses distinct persisted receipt keys for consecutive same-day runs', async () => {
    await runPhaseExtractAtoms(engine, { _transcripts: [], _pages: [] });
    await runPhaseExtractAtoms(engine, { _transcripts: [], _pages: [] });

    const receipts = await extractReceipts();
    expect(receipts).toHaveLength(2);
    expect(receipts[0].slug).not.toBe(receipts[1].slug);
  });
  test('dry-run no-work returns skipped without writing a receipt', async () => {
    const result = await runPhaseExtractAtoms(engine, {
      _transcripts: [],
      _pages: [],
      dryRun: true,
    });

    expect(result.status).toBe('skipped');
    expect(result.details?.reason).toBe('no_work');
    expect(result.details?.dry_run).toBe(true);
    expect(await extractReceipts()).toHaveLength(0);
  });


  test('extracts atoms from transcript via stub chat', async () => {
    const chat = stubChat(`[
      {"title":"Renders vs physical proof","atom_type":"insight","body":"Enterprise buyers want tangible prototypes."},
      {"title":"Founder lesson","atom_type":"anecdote","body":"Story about a founder."}
    ]`);
    const result = await runPhaseExtractAtoms(engine, {
      _transcripts: [{ filePath: '/fake/meeting.txt', content: 'content', contentHash: 'abc123def' }],
      _pages: [], // suppress page discovery — transcript-only test
      _chat: chat,
    });
    expect(result.status).toBe('ok');
    expect(result.details?.atoms_extracted).toBe(2);
    expect(result.details?.transcripts_processed).toBe(1);

    // Verify pages were written
    const rows = await engine.executeRaw<{ slug: string; type: string }>(
      `SELECT slug, type FROM pages WHERE type = 'atom'`,
    );
    expect(rows.length).toBe(2);
  });
  test('records fulfilled no-valid-atoms work as no_progress', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('no-progress-source', 'no-progress-source')
       ON CONFLICT DO NOTHING`,
    );
    const result = await runPhaseExtractAtoms(engine, {
      sourceId: 'no-progress-source',
      _transcripts: [{ filePath: '/empty.txt', content: 'content', contentHash: 'no-valid-atoms' }],
      _pages: [],
      _chat: stubChat('not valid atom JSON', {
        input_tokens: 100,
        output_tokens: 50,
        upstreamModelId: 'anthropic:claude-haiku-4-5',
      }),
    });

    expect(result.status).toBe('ok');
    expect(result.details?.atoms_extracted).toBe(0);
    const receipts = await extractReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('no-progress-source');
    expect(receipts[0].frontmatter.total_rows).toBe(0);
    expect(receipts[0].frontmatter.cost_usd).toBeCloseTo(0.00028);
    expect(receipts[0].frontmatter.model_id).toBe('anthropic:claude-haiku-4-5');
    expect(receipts[0].frontmatter.model_ids).toEqual(['anthropic:claude-haiku-4-5']);
    expect(receipts[0].frontmatter.terminal_status).toBe('ok');
    expect(receipts[0].frontmatter.terminal_reason).toBe('no_progress');
  });
  test('normalizes a bare Codex wire response identity in the receipt', async () => {
    const chat = stubChat(
      `[{"title":"x","atom_type":"insight","body":"b"}]`,
      { upstreamModelId: 'gpt-5.6-sol', model: 'codex:gpt-5.6-sol', providerId: 'codex' },
    );
    await runPhaseExtractAtoms(engine, {
      _transcripts: [{ filePath: '/x.txt', content: 'c', contentHash: 'receipt-model' }],
      _pages: [],
      _chat: chat,
    });

    const rows = await engine.executeRaw<{ frontmatter: Record<string, unknown> }>(
      `SELECT frontmatter FROM pages WHERE type = 'extract_receipt'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].frontmatter.model_ids).toEqual(['codex:gpt-5.6-sol']);
    expect(rows[0].frontmatter.model_id).toBe('codex:gpt-5.6-sol');
  });
  test('records a mismatched bare wire model rather than the selected model', async () => {
    await runPhaseExtractAtoms(engine, {
      _transcripts: [{ filePath: '/x.txt', content: 'c', contentHash: 'receipt-mismatch' }],
      _pages: [],
      _chat: stubChat(
        `[{"title":"x","atom_type":"insight","body":"b"}]`,
        {
          upstreamModelId: 'gpt-5.6-sol-upstream',
          model: 'codex:gpt-5.6-sol',
          providerId: 'codex',
        },
      ),
    });

    const rows = await engine.executeRaw<{ frontmatter: Record<string, unknown> }>(
      `SELECT frontmatter FROM pages WHERE type = 'extract_receipt'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].frontmatter.model_ids).toEqual(['codex:gpt-5.6-sol-upstream']);
    expect(rows[0].frontmatter.model_id).toBe('codex:gpt-5.6-sol-upstream');
  });

  test('leaves response provenance inconclusive for absent or invalid identities', async () => {
    for (const upstreamModelId of [undefined, 'not a model id']) {
      await resetPgliteState(engine);
      await runPhaseExtractAtoms(engine, {
        _transcripts: [{ filePath: '/x.txt', content: 'c', contentHash: `receipt-${String(upstreamModelId)}` }],
        _pages: [],
        _chat: stubChat(`[{"title":"x","atom_type":"insight","body":"b"}]`, { upstreamModelId }),
      });

      const rows = await engine.executeRaw<{ frontmatter: Record<string, unknown> }>(
        `SELECT frontmatter FROM pages WHERE type = 'extract_receipt'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].frontmatter.model_ids).toBeUndefined();
      expect(rows[0].frontmatter.model_id).toBeUndefined();
    }
  });

  test('records multiple response identities without claiming a legacy model_id', async () => {
    let call = 0;
    const chat = async (_o: ChatOpts) => {
      const upstreamModelId = [
        'other:gpt-5.6-sol',
        'codex:gpt-5.6-sol',
      ][call++];
      return {
        text: `[{"title":"x${call}","atom_type":"insight","body":"b"}]`,
        blocks: [],
        stopReason: 'end' as const,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'anthropic:claude-haiku-4-5',
        providerId: 'anthropic',
        upstreamModelId,
      } as ChatResult;
    };
    await runPhaseExtractAtoms(engine, {
      _transcripts: [
        { filePath: '/a.txt', content: 'a', contentHash: 'receipt-multi-a' },
        { filePath: '/b.txt', content: 'b', contentHash: 'receipt-multi-b' },
      ],
      _pages: [],
      _chat: chat as typeof import('../../src/core/ai/gateway.ts').chat,
    });

    const rows = await engine.executeRaw<{ frontmatter: Record<string, unknown> }>(
      `SELECT frontmatter FROM pages WHERE type = 'extract_receipt'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].frontmatter.model_ids).toEqual(['codex:gpt-5.6-sol', 'other:gpt-5.6-sol']);
    expect(rows[0].frontmatter.model_id).toBeUndefined();
  });

  test('dry-run counts but does NOT write', async () => {
    const chat = stubChat(`[{"title":"x","atom_type":"insight","body":"b"}]`);
    const result = await runPhaseExtractAtoms(engine, {
      _transcripts: [{ filePath: '/x.txt', content: 'c', contentHash: 'h' }],
      _pages: [],
      _chat: chat,
      dryRun: true,
    });
    expect(result.details?.atoms_extracted).toBe(1);
    expect(result.details?.dry_run).toBe(true);
    const rows = await engine.executeRaw<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pages WHERE type = 'atom'`,
    );
    expect(rows[0].count).toBe(0);
    expect(await extractReceipts()).toHaveLength(0);
  });

  test('records one terminal warn receipt after an ordinary per-item exception and continues', async () => {
    let callCount = 0;
    const chat = async (_o: ChatOpts) => {
      callCount++;
      if (callCount === 1) throw new Error('rate limit');
      return {
        text: `[{"title":"t","atom_type":"insight","body":"b"}]`,
        blocks: [],
        stopReason: 'end' as const,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'anthropic:claude-haiku-4-5',
        providerId: 'anthropic',
      };
    };
    const result = await runPhaseExtractAtoms(engine, {
      _transcripts: [
        { filePath: '/a.txt', content: 'a', contentHash: 'ha' },
        { filePath: '/b.txt', content: 'b', contentHash: 'hb' },
      ],
      _pages: [],
      _chat: chat as typeof import('../../src/core/ai/gateway.ts').chat,
    });
    expect(result.status).toBe('warn');
    expect(result.details?.atoms_extracted).toBe(1);
    expect((result.details?.failures as unknown[]).length).toBe(1);
    const receipts = await extractReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('default');
    expect(receipts[0].frontmatter.total_rows).toBe(1);
    expect(receipts[0].frontmatter.cost_usd).toBeCloseTo(0.00028);
    expect(receipts[0].frontmatter.model_id).toBeUndefined();
    expect(receipts[0].frontmatter.model_ids).toBeUndefined();
    expect(receipts[0].frontmatter.terminal_status).toBe('warn');
    expect(receipts[0].frontmatter.terminal_reason).toBe('item_failure');
  });
  test('classifies a production deadline timeout before admission as deadline_cancelled', async () => {
    const controller = new AbortController();
    controller.abort(deadlineTimeout());
    let calls = 0;
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('deadline-source', 'deadline-source')
       ON CONFLICT DO NOTHING`,
    );
    const result = await runPhaseExtractAtoms(engine, {
      sourceId: 'deadline-source',
      _transcripts: [{ filePath: '/a.txt', content: 'a', contentHash: 'deadline-pre-chat' }],
      _pages: [],
      abortSignal: controller.signal,
      _chat: async () => {
        calls++;
        throw new Error('should not be called');
      },
    });
    expect(calls).toBe(0);
    expect(result.status).toBe('warn');
    expect(result.details?.deadline_cancelled).toBe(true);
    expect(result.details?.aborted).toBe(false);
    expect(result.details?.failures).toEqual([]);
  });
  test('records one terminal deadline receipt before any item is admitted', async () => {
    const controller = new AbortController();
    controller.abort(deadlineTimeout());
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('receipt-deadline-source', 'receipt-deadline-source')
       ON CONFLICT DO NOTHING`,
    );

    const result = await runPhaseExtractAtoms(engine, {
      sourceId: 'receipt-deadline-source',
      _transcripts: [{ filePath: '/never-started.txt', content: 'x', contentHash: 'receipt-deadline-preflight' }],
      _pages: [],
      abortSignal: controller.signal,
      _chat: async () => { throw new Error('chat must not run after deadline'); },
    });

    expect(result.status).toBe('warn');
    const receipts = await extractReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('receipt-deadline-source');
    expect(receipts[0].frontmatter.total_rows).toBe(0);
    expect(receipts[0].frontmatter.cost_usd).toBe(0);
    expect(receipts[0].frontmatter.model_id).toBeUndefined();
    expect(receipts[0].frontmatter.model_ids).toBeUndefined();
    expect(receipts[0].frontmatter.terminal_status).toBe('warn');
    expect(receipts[0].frontmatter.terminal_reason).toBe('deadline_cancelled');
  });
  test('records a distinct caller-abort receipt as aborted', async () => {
    const controller = new AbortController();
    controller.abort(new DOMException('Caller stopped extraction', 'AbortError'));
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('receipt-caller-abort-source', 'receipt-caller-abort-source')
       ON CONFLICT DO NOTHING`,
    );

    const result = await runPhaseExtractAtoms(engine, {
      sourceId: 'receipt-caller-abort-source',
      _transcripts: [{ filePath: '/never-started.txt', content: 'x', contentHash: 'receipt-caller-abort' }],
      _pages: [],
      abortSignal: controller.signal,
      _chat: async () => { throw new Error('chat must not run after caller abort'); },
    });

    expect(result.status).toBe('warn');
    expect(result.details?.deadline_cancelled).toBe(false);
    expect(result.details?.aborted).toBe(true);
    const receipts = await extractReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('receipt-caller-abort-source');
    expect(receipts[0].frontmatter.total_rows).toBe(0);
    expect(receipts[0].frontmatter.cost_usd).toBe(0);
    expect(receipts[0].frontmatter.terminal_status).toBe('warn');
    expect(receipts[0].frontmatter.terminal_reason).toBe('aborted');
  });

  test('preserves completed atoms and records a truthful terminal receipt after partial success then abort', async () => {
    const controller = new AbortController();
    let calls = 0;
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('deadline-source', 'deadline-source')
       ON CONFLICT DO NOTHING`,
    );
    const chat = async (_opts: ChatOpts) => {
      calls++;
      controller.abort(deadlineTimeout());
      return {
        text: `[
          {"title":"first","atom_type":"insight","body":"one"},
          {"title":"second","atom_type":"quote","body":"two"}
        ]`,
        blocks: [],
        stopReason: 'end' as const,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'anthropic:claude-haiku-4-5',
        providerId: 'anthropic',
        upstreamModelId: 'anthropic:claude-haiku-4-5',
      } as ChatResult;
    };
    const result = await runPhaseExtractAtoms(engine, {
      sourceId: 'deadline-source',
      _transcripts: [
        { filePath: '/a.txt', content: 'a', contentHash: 'deadline-first' },
        { filePath: '/b.txt', content: 'b', contentHash: 'deadline-second' },
      ],
      _pages: [],
      abortSignal: controller.signal,
      _chat: chat as typeof import('../../src/core/ai/gateway.ts').chat,
    });
    expect(calls).toBe(1);
    expect(result.status).toBe('warn');
    expect(result.details?.atoms_extracted).toBe(2);
    expect(result.details?.deadline_cancelled).toBe(true);

    const atoms = await engine.executeRaw<{ source_id: string }>(
      `SELECT source_id FROM pages WHERE type = 'atom'`,
    );
    expect(atoms).toHaveLength(2);
    expect(atoms.every((atom) => atom.source_id === 'deadline-source')).toBe(true);
    const receipts = await engine.executeRaw<{ frontmatter: Record<string, unknown>; source_id: string }>(
      `SELECT source_id, frontmatter FROM pages WHERE type = 'extract_receipt'`,
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('deadline-source');
    expect(receipts[0].frontmatter.model_id).toBe('anthropic:claude-haiku-4-5');
    const rollups = await engine.executeRaw<{ halt_count: number; round_completed_count: number }>(
      `SELECT halt_count, round_completed_count
       FROM extract_rollup_7d WHERE kind = 'atoms' AND source_id = 'deadline-source'`,
    );
    expect(rollups).toHaveLength(1);
    expect(rollups[0].halt_count).toBe(1);
    expect(rollups[0].round_completed_count).toBe(0);
    expect(receipts[0].frontmatter.total_rows).toBe(2);
    expect(receipts[0].frontmatter.cost_usd).toBeCloseTo(0.00028);
    expect(receipts[0].frontmatter.model_ids).toEqual(['anthropic:claude-haiku-4-5']);
    expect(receipts[0].frontmatter.terminal_status).toBe('warn');
    expect(receipts[0].frontmatter.terminal_reason).toBe('deadline_cancelled');
  });
  test('finishes every atom write when the deadline fires mid-response', async () => {
    const controller = new AbortController();
    let atomWrites = 0;
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('deadline-source', 'deadline-source')
       ON CONFLICT DO NOTHING`,
    );
    const originalPutPage = engine.putPage;
    engine.putPage = async (...args: Parameters<typeof engine.putPage>) => {
      const written = await originalPutPage.apply(engine, args);
      if (args[1].type === 'atom' && ++atomWrites === 1) controller.abort(deadlineTimeout());
      return written;
    };
    try {
      const result = await runPhaseExtractAtoms(engine, {
        sourceId: 'deadline-source',
        _transcripts: [{ filePath: '/a.txt', content: 'a', contentHash: 'deadline-mid-write' }],
        _pages: [],
        abortSignal: controller.signal,
        _chat: stubChat(`[
          {"title":"first","atom_type":"insight","body":"one"},
          {"title":"second","atom_type":"quote","body":"two"}
        ]`, { upstreamModelId: 'anthropic:claude-haiku-4-5' }),
      });
      expect(result.status).toBe('warn');
      expect(result.details?.atoms_extracted).toBe(2);
      expect(atomWrites).toBe(2);
      expect(result.details?.deadline_cancelled).toBe(true);
    } finally {
      engine.putPage = originalPutPage;
    }

    const atoms = await engine.executeRaw<{ source_id: string }>(
      `SELECT source_id FROM pages WHERE type = 'atom'`,
    );
    expect(atoms).toHaveLength(2);
    expect(atoms.every((atom) => atom.source_id === 'deadline-source')).toBe(true);
  });
  test('continues after a non-abort atom write failure', async () => {
    let atomWrites = 0;
    let calls = 0;
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('deadline-source', 'deadline-source')
       ON CONFLICT DO NOTHING`,
    );
    const originalPutPage = engine.putPage;
    engine.putPage = async (...args: Parameters<typeof engine.putPage>) => {
      if (args[1].type === 'atom' && ++atomWrites === 1) {
        throw new Error('atom write failed');
      }
      return originalPutPage.apply(engine, args);
    };
    const chat = async (_opts: ChatOpts) => {
      calls++;
      return {
        text: `[{"title":"atom-${calls}","atom_type":"insight","body":"body"}]`,
        blocks: [],
        stopReason: 'end' as const,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'anthropic:claude-haiku-4-5',
        providerId: 'anthropic',
      } as ChatResult;
    };
    try {
      const result = await runPhaseExtractAtoms(engine, {
        sourceId: 'deadline-source',
        _transcripts: [
          { filePath: '/a.txt', content: 'a', contentHash: 'write-failure-first' },
          { filePath: '/b.txt', content: 'b', contentHash: 'write-failure-second' },
        ],
        _pages: [],
        _chat: chat as typeof import('../../src/core/ai/gateway.ts').chat,
      });
      expect(calls).toBe(2);
      expect(result.status).toBe('warn');
      expect(result.details?.atoms_extracted).toBe(1);
      expect(result.details?.deadline_cancelled).toBe(false);
      expect(result.details?.failures).toEqual([{ source: '/a.txt', error: 'atom write failed' }]);
    } finally {
      engine.putPage = originalPutPage;
    }

    const atoms = await engine.executeRaw<{ source_id: string }>(
      `SELECT source_id FROM pages WHERE type = 'atom'`,
    );
    expect(atoms).toHaveLength(1);
    expect(atoms[0].source_id).toBe('deadline-source');
  });
  test('halts after a pending chat rejects from the threaded abort signal', async () => {
    const controller = new AbortController();
    let calls = 0;
    let secondSignal: AbortSignal | undefined;
    let notifySecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => { notifySecond = resolve; });
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('deadline-source', 'deadline-source')
       ON CONFLICT DO NOTHING`,
    );
    const chat = async (opts: ChatOpts) => {
      calls++;
      if (calls === 2) {
        secondSignal = opts.abortSignal;
        notifySecond();
        return new Promise<ChatResult>((_resolve, reject) => {
          opts.abortSignal?.addEventListener('abort', () => reject(new Error('aborted request')), { once: true });
        });
      }
      return {
        text: `[{"title":"first","atom_type":"insight","body":"one"}]`,
        blocks: [],
        stopReason: 'end' as const,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'anthropic:claude-haiku-4-5',
        providerId: 'anthropic',
        upstreamModelId: 'anthropic:claude-haiku-4-5',
      } as ChatResult;
    };
    const run = runPhaseExtractAtoms(engine, {
      sourceId: 'deadline-source',
      _transcripts: [
        { filePath: '/a.txt', content: 'a', contentHash: 'deadline-pending-first' },
        { filePath: '/b.txt', content: 'b', contentHash: 'deadline-pending-second' },
        { filePath: '/c.txt', content: 'c', contentHash: 'deadline-pending-third' },
      ],
      _pages: [],
      abortSignal: controller.signal,
      _chat: chat as typeof import('../../src/core/ai/gateway.ts').chat,
    });
    await secondStarted;
    expect(secondSignal).toBe(controller.signal);
    controller.abort(deadlineTimeout());
    const result = await run;
    expect(calls).toBe(2);
    expect(result.status).toBe('warn');
    expect(result.details?.atoms_extracted).toBe(1);
    expect(result.details?.deadline_cancelled).toBe(true);
    expect(result.details?.failures).toEqual([]);

    const receipts = await engine.executeRaw<{ source_id: string; frontmatter: Record<string, unknown> }>(
      `SELECT source_id, frontmatter FROM pages WHERE type = 'extract_receipt'`,
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('deadline-source');
    expect(receipts[0].frontmatter.model_id).toBe('anthropic:claude-haiku-4-5');
    expect(receipts[0].frontmatter.cost_usd).toBeCloseTo(0.00028);
    const defaultAtoms = await engine.executeRaw<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pages WHERE type = 'atom' AND source_id = 'default'`,
    );
    expect(defaultAtoms[0].count).toBe(0);
    const rollups = await engine.executeRaw<{ halt_count: number; round_completed_count: number }>(
      `SELECT halt_count, round_completed_count
       FROM extract_rollup_7d WHERE kind = 'atoms' AND source_id = 'deadline-source'`,
    );
    expect(rollups).toHaveLength(1);
    expect(rollups[0].halt_count).toBe(1);
    expect(rollups[0].round_completed_count).toBe(0);
  });
  test('records one terminal receipt for a terminal chat exception without inventing model identity', async () => {
    const result = await runPhaseExtractAtoms(engine, {
      _transcripts: [{ filePath: '/throws.txt', content: 'x', contentHash: 'receipt-terminal-throw' }],
      _pages: [],
      _chat: async () => { throw new Error('terminal gateway failure'); },
    });

    expect(result.status).toBe('warn');
    expect(result.details?.failures).toEqual([{ source: '/throws.txt', error: 'terminal gateway failure' }]);
    const receipts = await extractReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].source_id).toBe('default');
    expect(receipts[0].frontmatter.total_rows).toBe(0);
    expect(receipts[0].frontmatter.cost_usd).toBe(0);
    expect(receipts[0].frontmatter.model_id).toBeUndefined();
    expect(receipts[0].frontmatter.model_ids).toBeUndefined();
    expect(receipts[0].frontmatter.terminal_status).toBe('warn');
    expect(receipts[0].frontmatter.terminal_reason).toBe('item_failure');
  });

  test('reports a single terminal receipt write failure without losing committed atoms', async () => {
    const originalPutPage = engine.putPage;
    let receiptWrites = 0;
    let attemptedReceipt: Record<string, unknown> | undefined;
    engine.putPage = async (...args: Parameters<typeof engine.putPage>) => {
      if (args[1].type === 'extract_receipt') {
        receiptWrites++;
        attemptedReceipt = args[1].frontmatter;
        throw new Error('receipt storage unavailable');
      }
      return originalPutPage.apply(engine, args);
    };

    try {
      const result = await runPhaseExtractAtoms(engine, {
        _transcripts: [{ filePath: '/durable.txt', content: 'x', contentHash: 'receipt-write-failure' }],
        _pages: [],
        _chat: stubChat(`[{"title":"durable atom","atom_type":"insight","body":"committed before receipt failure"}]`),
      });

      expect(result.status).toBe('warn');
      expect(result.details?.receipt_write_failed).toBe(true);
      expect(result.details?.receipt_write_error).toBe('receipt storage unavailable');
    } finally {
      engine.putPage = originalPutPage;
    }

    expect(receiptWrites).toBe(1);
    expect(attemptedReceipt?.total_rows).toBe(1);
    expect(attemptedReceipt?.cost_usd).toBeCloseTo(0.00028);
    expect(attemptedReceipt?.model_id).toBeUndefined();
    expect(attemptedReceipt?.model_ids).toBeUndefined();
    expect(attemptedReceipt?.terminal_status).toBe('ok');
    expect(attemptedReceipt?.terminal_reason).toBe('completed');
    const atoms = await engine.executeRaw<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pages WHERE type = 'atom'`,
    );
    expect(atoms[0].count).toBe(1);
    expect(await extractReceipts()).toHaveLength(0);
  });

  // v0.41.2.1 regression case (D9 #14 wording): with _pages:[] and same
  // _transcripts, all PRE-EXISTING PhaseResult.details fields match
  // pre-fix values byte-for-byte. The new fields (pages_processed,
  // pages_total, pages_skipped_budget, duplicates_skipped) exist but
  // are zeros. Closes the "transcript path silently regresses" risk.
  test('legacy transcript-only fields unchanged when _pages:[] (regression guard)', async () => {
    const chat = stubChat(`[{"title":"r","atom_type":"insight","body":"b"}]`);
    const result = await runPhaseExtractAtoms(engine, {
      _transcripts: [{ filePath: '/regression.txt', content: 'c', contentHash: 'rH' }],
      _pages: [],
      _chat: chat,
    });
    expect(result.status).toBe('ok');
    // Pre-existing fields — must keep their pre-fix values verbatim
    expect(result.details?.atoms_extracted).toBe(1);
    expect(result.details?.transcripts_processed).toBe(1);
    expect(result.details?.transcripts_total).toBe(1);
    expect(result.details?.transcripts_skipped_budget).toBe(0);
    expect(result.details?.failures).toEqual([]);
    expect(result.details?.budget_usd).toBe(0.3);
    expect(result.details?.source_id).toBe('default');
    expect(result.details?.dry_run).toBe(false);
    // New additive fields — zero when no page work
    expect(result.details?.pages_processed).toBe(0);
    expect(result.details?.pages_total).toBe(0);
    expect(result.details?.pages_skipped_budget).toBe(0);
    expect(result.details?.duplicates_skipped).toBe(0);
  });
});

describe('v0.41 T6: runPhaseSynthesizeConcepts via stubbed chat', () => {
  test('no-op when no atoms have concept refs', async () => {
    const result = await runPhaseSynthesizeConcepts(engine, { _atoms: [] });
    expect(result.status).toBe('skipped');
    expect(result.details?.reason).toBe('no_atoms');
  });

  test('groups atoms by concept and assigns tier by count', async () => {
    const atoms: Array<{ slug: string; title: string; body: string; concept_refs: string[] }> = [];
    for (let i = 0; i < 12; i++) {
      atoms.push({
        slug: `atoms/2026-05-24/atom-${i}`,
        title: `Atom ${i}`,
        body: `Body of atom ${i}.`,
        concept_refs: ['ai-agents'],
      });
    }
    for (let i = 0; i < 6; i++) {
      atoms.push({
        slug: `atoms/2026-05-24/founder-${i}`,
        title: `Founder ${i}`,
        body: `Founder body ${i}.`,
        concept_refs: ['founder-psychology'],
      });
    }
    for (let i = 0; i < 3; i++) {
      atoms.push({
        slug: `atoms/2026-05-24/hw-${i}`,
        title: `HW ${i}`,
        body: `HW body ${i}.`,
        concept_refs: ['hardware-renaissance'],
      });
    }

    const chat = stubChat('AI agents are software factories.');
    const result = await runPhaseSynthesizeConcepts(engine, { _atoms: atoms, _chat: chat });
    expect(result.status).toBe('ok');
    expect(result.details?.concepts_written).toBe(3);
    const tiers = result.details?.tier_counts as Record<string, number>;
    expect(tiers.T1).toBe(1); // ai-agents (12)
    expect(tiers.T2).toBe(1); // founder-psychology (6)
    expect(tiers.T3).toBe(1); // hardware-renaissance (3)
  });

  test('atoms with no concept refs are filtered out', async () => {
    const atoms = [
      { slug: 's1', title: 't1', body: 'b1', concept_refs: [] },
      { slug: 's2', title: 't2', body: 'b2', concept_refs: [] },
    ];
    const result = await runPhaseSynthesizeConcepts(engine, { _atoms: atoms });
    expect(result.status).toBe('skipped');
  });

  test('concept count below T3 threshold (2) is filtered out', async () => {
    const atoms = [{ slug: 's', title: 't', body: 'b', concept_refs: ['only-one-mention'] }];
    const result = await runPhaseSynthesizeConcepts(engine, { _atoms: atoms });
    expect(result.status).toBe('skipped');
    expect(result.details?.reason).toBe('no_groups_above_threshold');
  });

  test('T3 concepts use deterministic narrative (no LLM call)', async () => {
    const atoms = [
      { slug: 'a1', title: 'A1', body: 'b1', concept_refs: ['theme'] },
      { slug: 'a2', title: 'A2', body: 'b2', concept_refs: ['theme'] },
    ];
    let chatCalled = false;
    const chat = async (_o: ChatOpts) => {
      chatCalled = true;
      return stubChat('should not be called')(_o);
    };
    await runPhaseSynthesizeConcepts(engine, { _atoms: atoms, _chat: chat as typeof import('../../src/core/ai/gateway.ts').chat });
    expect(chatCalled).toBe(false);
  });

  test('dry-run counts but does NOT write', async () => {
    const atoms = Array.from({ length: 6 }, (_, i) => ({
      slug: `s${i}`,
      title: `T${i}`,
      body: `b${i}`,
      concept_refs: ['theme'],
    }));
    const chat = stubChat('synthesized narrative');
    const result = await runPhaseSynthesizeConcepts(engine, {
      _atoms: atoms,
      _chat: chat,
      dryRun: true,
    });
    expect(result.details?.concepts_written).toBe(1);
    expect(result.details?.dry_run).toBe(true);
    const rows = await engine.executeRaw<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pages WHERE type = 'concept' AND slug LIKE 'concepts/%'`,
    );
    expect(rows[0].count).toBe(0);
  });

  test('T1 concept gets LLM-synthesized narrative', async () => {
    const atoms = Array.from({ length: 12 }, (_, i) => ({
      slug: `a${i}`,
      title: `T${i}`,
      body: `b${i}`,
      concept_refs: ['theme'],
    }));
    const chat = stubChat('Custom synthesized narrative from LLM.');
    await runPhaseSynthesizeConcepts(engine, { _atoms: atoms, _chat: chat });
    const rows = await engine.executeRaw<{ compiled_truth: string }>(
      `SELECT compiled_truth FROM pages WHERE slug = 'concepts/theme'`,
    );
    expect(rows[0].compiled_truth).toContain('Custom synthesized narrative');
  });
});

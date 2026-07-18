/**
 * issue #1678 — bounded single-hold extract_atoms drain loop.
 *
 * Pure-over-injected-deps, so no DB / LLM / lock primitive. Pins:
 *  - drains to empty (rediscovers each batch via countRemaining), stops 'drained'
 *  - the wallclock window bounds the loop, stops 'window' with remaining > 0
 *  - a zero-progress batch stops the loop (no hot loop burning budget)
 *  - a busy lock (withLock throws) propagates so the caller reports skipped
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  runExtractAtomsDrain,
  type ExtractAtomsDrainDeps,
} from '../src/core/cycle/extract-atoms-drain.ts';
import { isProtectedJobName, PROTECTED_JOB_NAMES } from '../src/core/minions/protected-names.ts';

function seq(values: Array<number | null>): () => Promise<number | null> {
  let i = 0;
  return async () => values[Math.min(i++, values.length - 1)];
}

const passThroughLock: ExtractAtomsDrainDeps['withLock'] = (work) => work();

describe('runExtractAtomsDrain (issue #1678)', () => {
  it('drains to empty and reports stopped=drained', async () => {
    let batches = 0;
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: seq([3, 2, 1, 0, 0]),
        runBatch: async () => { batches++; return { extracted: 1, skipped: 0 }; },
        now: () => 0,
      },
      { windowMs: 1_000_000 },
    );
    expect(result.stopped).toBe('drained');
    expect(result.remaining).toBe(0);
    expect(result.batches).toBe(3);
    expect(result.extracted).toBe(3);
    expect(batches).toBe(3);
  });

  it('stops at the wallclock window with remaining > 0', async () => {
    // Deadline checks now run before and after every count/batch, so remain
    // below the deadline for both admissions and cross it after batch two.
    const times = [0, 50, 50, 50, 50, 50, 999_999];
    let ti = 0;
    const now = () => times[Math.min(ti++, times.length - 1)];
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 5, // never drains
        runBatch: async () => ({ extracted: 1, skipped: 0 }),
        now,
      },
      { windowMs: 100 },
    );
    expect(result.stopped).toBe('window');
    expect(result.remaining).toBe(5);
    expect(result.batches).toBe(2);
  });

  it('stops on a zero-progress batch (no hot loop)', async () => {
    let batches = 0;
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 5,
        runBatch: async () => { batches++; return { extracted: 0, skipped: 0 }; },
        now: () => 0,
      },
      { windowMs: 1_000_000 },
    );
    expect(result.stopped).toBe('no_progress');
    expect(batches).toBe(1);
    expect(result.remaining).toBe(5);
  });

  it('propagates a busy-lock error (caller reports cycle_already_running)', async () => {
    class FakeBusy extends Error {}
    await expect(
      runExtractAtomsDrain(
        {
          withLock: () => { throw new FakeBusy('held'); },
          countRemaining: async () => 5,
          runBatch: async () => ({ extracted: 1, skipped: 0 }),
          now: () => 0,
        },
        { windowMs: 1000 },
      ),
    ).rejects.toThrow('held');
  });

  it('respects maxBatches as a belt-and-suspenders cap', async () => {
    let batches = 0;
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 999, // never drains
        runBatch: async () => { batches++; return { extracted: 1, skipped: 0 }; },
        now: () => 0, // window never elapses
      },
      { windowMs: 1_000_000, maxBatches: 4 },
    );
    expect(result.stopped).toBe('max_batches');
    expect(batches).toBe(4);
  });
  it('does not let a completed batch mask a window terminal', async () => {
    const times = [0, 0, 0, 100];
    let timeIndex = 0;
    const finalized: Array<{ reason?: string; status: string }> = [];
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 1,
        runBatch: async () => ({ extracted: 1, skipped: 0, terminalReason: 'completed' }),
        now: () => times[Math.min(timeIndex++, times.length - 1)],
        finalize: async (facts) => { finalized.push({ reason: facts.terminalReason, status: facts.status }); },
      },
      { windowMs: 100 },
    );
    expect(result.stopped).toBe('window');
    expect(result.terminalReason).toBe('deadline_cancelled');
    expect(result.status).toBe('warn');
    expect(finalized).toEqual([{ reason: 'deadline_cancelled', status: 'warn' }]);
  });

  it('does not let a completed batch mask a max-batches terminal', async () => {
    const finalized: Array<{ reason?: string; status: string }> = [];
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 1,
        runBatch: async () => ({ extracted: 1, skipped: 0, terminalReason: 'completed' }),
        now: () => 0,
        finalize: async (facts) => { finalized.push({ reason: facts.terminalReason, status: facts.status }); },
      },
      { windowMs: 1_000, maxBatches: 1 },
    );
    expect(result.stopped).toBe('max_batches');
    expect(result.terminalReason).toBe('max_batches');
    expect(result.status).toBe('warn');
    expect(finalized).toEqual([{ reason: 'max_batches', status: 'warn' }]);
  });
  it('disposes the deadline exactly once on a normal drained exit', async () => {
    const controller = new AbortController();
    let disposeCalls = 0;
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 0,
        runBatch: async () => ({ extracted: 1, skipped: 0 }),
        now: () => 0,
        createDeadline: () => ({
          signal: controller.signal,
          dispose: () => { disposeCalls++; },
        }),
      },
      { windowMs: 100 },
    );
    expect(result.stopped).toBe('drained');
    expect(disposeCalls).toBe(1);
  });
  it('stops at a manual deadline after count without admitting a batch', async () => {
    const controller = new AbortController();
    let disposeCalls = 0;
    let batches = 0;
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => {
          controller.abort();
          return 5;
        },
        runBatch: async () => { batches++; return { extracted: 1, skipped: 0 }; },
        now: () => 0,
        createDeadline: () => ({
          signal: controller.signal,
          dispose: () => { disposeCalls++; },
        }),
      },
      { windowMs: 100 },
    );
    expect(result.stopped).toBe('window');
    expect(batches).toBe(0);
    expect(disposeCalls).toBe(1);
  });

  it('stops after an aborted batch without admitting another static-clock batch', async () => {
    const controller = new AbortController();
    let batches = 0;
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 5,
        runBatch: async (signal) => {
          batches++;
          expect(signal).not.toBe(controller.signal);
          expect(signal.aborted).toBe(false);
          controller.abort();
          return { extracted: 1, skipped: 0 };
        },
        now: () => 0,
        createDeadline: () => ({ signal: controller.signal, dispose: () => {} }),
      },
      { windowMs: 100 },
    );
    expect(result.stopped).toBe('window');
    expect(batches).toBe(1);
  });

  it('gives a deadline precedence over no-progress and a final zero count', async () => {
    const controller = new AbortController();
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: seq([5, 0]),
        runBatch: async () => {
          controller.abort();
          return { extracted: 0, skipped: 0 };
        },
        now: () => 0,
        createDeadline: () => ({ signal: controller.signal, dispose: () => {} }),
      },
      { windowMs: 100 },
    );
    expect(result.stopped).toBe('window');
    expect(result.remaining).toBe(0);
  });
  it('distinguishes a caller abort from the drain deadline', async () => {
    const caller = new AbortController();
    caller.abort(new DOMException('Minion cancelled', 'AbortError'));
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: async () => 5,
        runBatch: async () => ({ extracted: 1, skipped: 0 }),
        now: () => 0,
      },
      { windowMs: 1_000, abortSignal: caller.signal },
    );
    expect(result.stopped).toBe('aborted');
    expect(result.status).toBe('warn');
    expect(result.batches).toBe(0);
  });

  it('preserves an item failure for a drained batch', async () => {
    const result = await runExtractAtomsDrain(
      {
        withLock: passThroughLock,
        countRemaining: seq([1, 0]),
        runBatch: async () => ({
          extracted: 1,
          skipped: 0,
          estimatedSpendUsd: 0.001,
          terminalReason: 'item_failure',
          modelIds: ['anthropic:haiku'],
        }),
        now: () => 0,
      },
      { windowMs: 1_000 },
    );
    expect(result.status).toBe('warn');
    expect(result.terminalReason).toBe('item_failure');
    expect(result.estimatedSpendUsd).toBe(0.001);
    expect(result.modelIds).toEqual(['anthropic:haiku']);
  });

  it('disposes the deadline exactly once when the loop throws', async () => {
    const controller = new AbortController();
    let disposeCalls = 0;
    await expect(
      runExtractAtomsDrain(
        {
          withLock: passThroughLock,
          countRemaining: async () => { throw new Error('count failed'); },
          runBatch: async () => ({ extracted: 1, skipped: 0 }),
          now: () => 0,
          createDeadline: () => ({
            signal: controller.signal,
            dispose: () => { disposeCalls++; },
          }),
        },
        { windowMs: 100 },
      ),
    ).rejects.toThrow('count failed');
    expect(disposeCalls).toBe(1);
  });
});
describe('drain terminal finalizer ownership', () => {
  function lockedDeps(overrides: Partial<ExtractAtomsDrainDeps> = {}) {
    let lockHeld = false;
    const finalizerCalls: Array<{ lockHeld: boolean; reason?: string; batches: number }> = [];
    return {
      finalizerCalls,
      deps: {
        withLock: async (work) => {
          lockHeld = true;
          try { return await work(); } finally { lockHeld = false; }
        },
        countRemaining: async () => 0,
        runBatch: async () => ({ extracted: 1, skipped: 0 }),
        now: () => 0,
        finalize: async (facts) => {
          finalizerCalls.push({ lockHeld, reason: facts.terminalReason, batches: facts.batches });
        },
        ...overrides,
      } satisfies ExtractAtomsDrainDeps,
    };
  }

  it('finalizes once inside the lock for a zero-batch drain', async () => {
    const { deps, finalizerCalls } = lockedDeps();
    await runExtractAtomsDrain(deps, { windowMs: 100 });
    expect(finalizerCalls).toEqual([{ lockHeld: true, reason: 'no_work', batches: 0 }]);
  });

  it('finalizes once inside the lock after multiple batches', async () => {
    const { deps, finalizerCalls } = lockedDeps({ countRemaining: seq([2, 1, 0]) });
    await runExtractAtomsDrain(deps, { windowMs: 100 });
    expect(finalizerCalls).toEqual([{ lockHeld: true, reason: 'completed', batches: 2 }]);
  });

  it('finalizes deadline and caller-abort terminals once inside the lock', async () => {
    const deadline = new AbortController();
    const deadlineCase = lockedDeps({
      countRemaining: async () => { deadline.abort(); return 1; },
      createDeadline: () => ({ signal: deadline.signal, dispose: () => {} }),
    });
    await runExtractAtomsDrain(deadlineCase.deps, { windowMs: 100 });
    expect(deadlineCase.finalizerCalls).toEqual([{ lockHeld: true, reason: 'deadline_cancelled', batches: 0 }]);

    const caller = new AbortController();
    caller.abort();
    const abortCase = lockedDeps();
    await runExtractAtomsDrain(abortCase.deps, { windowMs: 100, abortSignal: caller.signal });
    expect(abortCase.finalizerCalls).toEqual([{ lockHeld: true, reason: 'aborted', batches: 0 }]);
  });

  it('finalizes once before rethrowing a loop exception', async () => {
    let finalizerCalls = 0;
    const { deps } = lockedDeps({
      countRemaining: async () => { throw new Error('count failed'); },
      finalize: async () => {
        finalizerCalls++;
        throw new Error('receipt unavailable');
      },
    });
    await expect(runExtractAtomsDrain(deps, { windowMs: 100 })).rejects.toThrow('count failed');
    expect(finalizerCalls).toBe(1);
  });

  it('turns finalizer failure into warn without retrying', async () => {
    let calls = 0;
    const { deps } = lockedDeps({
      finalize: async () => {
        calls++;
        throw new Error('receipt unavailable');
      },
    });
    const result = await runExtractAtomsDrain(deps, { windowMs: 100 });
    expect(calls).toBe(1);
    expect(result.status).toBe('warn');
    expect(result.receiptWriteError).toBe('receipt unavailable');
  });
  it('reports a receipt-only finalization failure without a rollup error', async () => {
    const { deps } = lockedDeps({
      finalize: async () => ({ receiptWriteError: 'receipt unavailable' }),
    });
    const result = await runExtractAtomsDrain(deps, { windowMs: 100 });
    expect(result.status).toBe('warn');
    expect(result.receiptWriteError).toBe('receipt unavailable');
    expect(result.rollupWriteError).toBeUndefined();
  });

  it('reports a rollup-only finalization failure without a receipt error', async () => {
    const { deps } = lockedDeps({
      finalize: async () => ({ rollupWriteError: 'rollup unavailable' }),
    });
    const result = await runExtractAtomsDrain(deps, { windowMs: 100 });
    expect(result.status).toBe('warn');
    expect(result.rollupWriteError).toBe('rollup unavailable');
    expect(result.receiptWriteError).toBeUndefined();
    expect(result.receiptWriteFailed).toBe(false);
  });
});

// #1685 GAP D (CODEX #1) — the auto-drain Minion job burns Haiku, so it must be
// PROTECTED: no MCP/OAuth-scoped caller can submit it; only trusted local
// callers (autopilot, explicit CLI with --allow-protected) can.
describe('extract-atoms-drain protected-name membership', () => {
  it('extract-atoms-drain is PROTECTED', () => {
    expect(isProtectedJobName('extract-atoms-drain')).toBe(true);
    expect(PROTECTED_JOB_NAMES.has('extract-atoms-drain')).toBe(true);
  });
});

// #1685 GAP D / 5A — the shared wiring helper is the single drain path. The
// "drain holds the same cycle lock id as the routine cycle" contract (moved out
// of dream.ts in the 5A refactor) lives here now.
describe('shared wiring helper holds the cycle lock (5A)', () => {
  const src = readFileSync(
    join(import.meta.dir, '../src/core/cycle/extract-atoms-drain.ts'),
    'utf8',
  );
  it('runExtractAtomsDrainForSource uses cycleLockIdFor(opts.sourceId) + withRefreshingLock', () => {
    expect(src).toContain('runExtractAtomsDrainForSource');
    expect(src).toContain('cycleLockIdFor(opts.sourceId)');
    expect(src).toContain('withRefreshingLock(engine, lockId');
  });
});
describe('extract-atoms-drain Minion cancellation wiring', () => {
  const src = readFileSync(
    join(import.meta.dir, '../src/commands/jobs.ts'),
    'utf8',
  );
  it('threads the job AbortSignal into the shared drain helper', () => {
    expect(src).toContain('abortSignal: job.signal');
  });
});

/**
 * issue #1678 — bounded single-hold drain for extract_atoms.
 *
 * The operator/agent escape hatch for a backlog the routine cycle won't touch
 * (pack-gated off) or can't keep up with. Design per Codex #8/#9/#10:
 *
 *  - SINGLE continuous lock hold (no release/reacquire between batches). The
 *    caller wraps the loop in `withRefreshingLock(cycleLockIdFor(sourceId))` —
 *    the SAME lock id the routine cycle uses for that source — so the two
 *    genuinely contend (no source-vs-legacy lock mismatch) and there's no
 *    release-gap where autopilot/sync could mutate pages mid-drain (which would
 *    let the drain extract atoms from stale content).
 *  - REDISCOVER eligibility each batch (the injected `runBatch` re-runs the
 *    NOT-EXISTS-on-source_hash discovery), so stale content simply doesn't
 *    match — no cross-window cursor of page lists.
 *  - BOUNDED by a wallclock window; reports `remaining` so a cron/agent loop
 *    knows whether to run again.
 *
 * Pure over injected deps: no DB, no LLM, no lock primitive imported here, so
 * the loop logic is unit-testable. The wiring helper `runExtractAtomsDrainForSource`
 * (below) builds the real deps; it uses DYNAMIC imports so this module's static
 * graph stays empty and the pure-loop unit tests don't drag in db-lock / cycle.
 */

import type { BrainEngine } from '../engine.ts';

export interface ExtractAtomsDrainDeadline {
  signal: AbortSignal;
  dispose(): void;
}

export interface ExtractAtomsDrainDeps {
  /**
   * Run the loop body while holding the cycle lock. Implemented by the caller
   * via `withRefreshingLock`. MUST throw when the lock is held by another
   * process (e.g. `LockUnavailableError`) — the drain lets that propagate so
   * the caller can report `cycle_already_running` and exit, matching the
   * routine cycle's skip contract.
   */
  withLock: <T>(work: () => Promise<T>) => Promise<T>;
  /** Process one bounded batch (rediscovers eligibility), returning committed facts. */
  runBatch: (abortSignal: AbortSignal) => Promise<ExtractAtomsDrainBatchResult>;
  /** Count remaining eligible-but-unextracted pages, or null on query error. */
  countRemaining: () => Promise<number | null>;
  /** Injectable clock. Production: Date.now. */
  now: () => number;
  /** Injectable, drain-lifetime absolute deadline signal factory. */
  createDeadline?: (deadline: number) => ExtractAtomsDrainDeadline;
  /** Optional progress sink (one line per batch). */
  onBatch?: (info: { batch: number; extracted: number; remaining: number | null }) => void;
  /**
   * Performs the single aggregate terminal write while the drain lock is held.
   * Returning a write error marks the result warn; throwing never masks loop errors.
   */
  finalize?: (facts: ExtractAtomsDrainResult) => Promise<{
    receiptWriteError?: string;
    rollupWriteError?: string;
  } | void>;
}
export interface ExtractAtomsDrainBatchResult {
  extracted: number;
  skipped: number;
  estimatedSpendUsd?: number;
  modelIds?: string[];
  modelIdentityComplete?: boolean;
  terminalReason?: string;
}

export interface ExtractAtomsDrainOpts {
  /** Wallclock budget in ms. The loop stops after this elapses. */
  windowMs: number;
  /** Hard cap on batches (belt-and-suspenders against a 0-progress loop). Default 1000. */
  maxBatches?: number;
  /** Optional caller cancellation. Deadline and caller cancellation remain distinct. */
  abortSignal?: AbortSignal;
}

export interface ExtractAtomsDrainResult {
  phase: 'extract_atoms';
  status: 'ok' | 'warn' | 'skipped';
  extracted: number;
  skipped: number;
  /** Eligible pages still pending after the window. null if the count errored. */
  remaining: number | null;
  /** Batches actually processed. */
  batches: number;
  /** Why the loop stopped: drained | window | no_progress | max_batches | aborted. */
  stopped: 'drained' | 'window' | 'no_progress' | 'max_batches' | 'aborted';
  estimatedSpendUsd: number;
  modelIds?: string[];
  modelIdentityComplete: boolean;
  receiptWriteFailed: boolean;
  terminalReason?: string;
  receiptWriteError?: string;
  rollupWriteError?: string;
}

export async function runExtractAtomsDrain(
  deps: ExtractAtomsDrainDeps,
  opts: ExtractAtomsDrainOpts,
): Promise<ExtractAtomsDrainResult> {
  const maxBatches = opts.maxBatches ?? 1000;
  return deps.withLock(async () => {
    const deadline = deps.now() + opts.windowMs;
    const deadlineHandle = (deps.createDeadline ?? createDeadline)(deadline);
    const signal = composeAbortSignals(deadlineHandle.signal, opts.abortSignal);
    let extracted = 0;
    let skipped = 0;
    let batches = 0;
    let estimatedSpendUsd = 0;
    let receiptWriteFailed = false;
    let modelIdentityComplete = true;
    const modelIds = new Set<string>();
    let itemFailure = false;
    let loopFailed = false;
    let stopped: ExtractAtomsDrainResult['stopped'] = 'window';
    let remaining: number | null = null;
    const cancellationStopped = () => {
      if (deadlineHandle.signal.aborted) return 'window' as const;
      if (opts.abortSignal?.aborted) return 'aborted' as const;
      return undefined;
    };
    const facts = (): ExtractAtomsDrainResult => {
      const reason = loopFailed ? 'exception'
        : stopped === 'aborted' ? 'aborted' : stopped === 'window' ? 'deadline_cancelled'
          : stopped === 'no_progress' ? 'no_progress' : stopped === 'max_batches' ? 'max_batches'
            : stopped === 'drained' ? (itemFailure ? 'item_failure' : extracted === 0 ? 'no_work' : 'completed')
              : 'exception';
      const status = receiptWriteFailed || itemFailure || stopped !== 'drained'
        || reason === 'item_failure' || reason === 'exception'
        ? 'warn' : reason === 'no_work' ? 'skipped' : 'ok';
      return {
        phase: 'extract_atoms', status, extracted, skipped, remaining, batches, stopped,
        estimatedSpendUsd, modelIds: modelIdentityComplete && modelIds.size > 0 ? [...modelIds].sort() : undefined,
        modelIdentityComplete, receiptWriteFailed, terminalReason: reason,
      };
    };
    const finalize = async (loopError?: unknown): Promise<ExtractAtomsDrainResult> => {
      const result = facts();
      if (!deps.finalize) return result;
      try {
        const outcome = await deps.finalize(result);
        if (outcome?.rollupWriteError !== undefined) {
          result.rollupWriteError = outcome.rollupWriteError;
          result.status = 'warn';
        }
        if (outcome?.receiptWriteError !== undefined) {
          result.receiptWriteFailed = true;
          result.receiptWriteError = outcome.receiptWriteError;
          result.status = 'warn';
        }
      } catch (error) {
        if (loopError !== undefined) return result;
        result.receiptWriteFailed = true;
        result.receiptWriteError = error instanceof Error ? error.message : String(error);
        result.status = 'warn';
      }
      return result;
    };

    try {
      try {
        while (true) {
          const cancelled = cancellationStopped();
          if (cancelled) { stopped = cancelled; break; }
          if (deps.now() >= deadline) { stopped = 'window'; break; }
          if (batches >= maxBatches) { stopped = 'max_batches'; break; }
          const before = await deps.countRemaining();
          const cancelledAfterCount = cancellationStopped();
          if (cancelledAfterCount) { stopped = cancelledAfterCount; break; }
          if (deps.now() >= deadline) { stopped = 'window'; break; }
          if (before === 0) { stopped = 'drained'; break; }
          const r = await deps.runBatch(signal);
          extracted += r.extracted;
          skipped += r.skipped;
          estimatedSpendUsd += r.estimatedSpendUsd ?? 0;
          modelIdentityComplete &&= r.modelIdentityComplete !== false;
          for (const modelId of r.modelIds ?? []) modelIds.add(modelId);
          itemFailure ||= r.terminalReason === 'item_failure';
          batches++;
          deps.onBatch?.({ batch: batches, extracted: r.extracted, remaining: before });
          const cancelledAfterBatch = cancellationStopped();
          if (cancelledAfterBatch) { stopped = cancelledAfterBatch; break; }
          if (deps.now() >= deadline) { stopped = 'window'; break; }
          if (r.extracted === 0 && r.skipped === 0) { stopped = 'no_progress'; break; }
        }
        remaining = await deps.countRemaining();
        const cancelled = cancellationStopped();
        if (cancelled) stopped = cancelled;
        else if (deps.now() >= deadline) stopped = 'window';
        else if (remaining === 0) stopped = 'drained';
        return await finalize();
      } catch (error) {
        loopFailed = true;
        await finalize(error);
        throw error;
      }
    } finally {
      signal.dispose();
      deadlineHandle.dispose();
    }
  });
}

function createDeadline(deadline: number): ExtractAtomsDrainDeadline {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('Extract atoms drain deadline exceeded', 'TimeoutError')),
    Math.max(0, deadline - Date.now()),
  );
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  };
}
function composeAbortSignals(deadlineSignal: AbortSignal, callerSignal?: AbortSignal): AbortSignal & { dispose(): void } {
  const controller = new AbortController();
  const abortDeadline = () => controller.abort(deadlineSignal.reason);
  const abortCaller = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) abortCaller();
  else if (deadlineSignal.aborted) abortDeadline();
  else {
    deadlineSignal.addEventListener('abort', abortDeadline, { once: true });
    callerSignal?.addEventListener('abort', abortCaller, { once: true });
  }
  return Object.assign(controller.signal, {
    dispose: () => {
      deadlineSignal.removeEventListener('abort', abortDeadline);
      callerSignal?.removeEventListener('abort', abortCaller);
    },
  });
}


// ─── Shared wiring helper (v0.42.x #1685 DECISION 5A) ──────────────────────
//
// ONE drain path, three callers: `gbrain dream --phase extract_atoms --drain`
// (dream.ts), the `extract-atoms-drain` Minion handler (jobs.ts), and the
// autopilot auto-drain submission (which routes through the handler). Before
// this helper the lock/batch/count wiring lived inline in dream.ts:482; a second
// copy in the handler would let lock id / window default / defer-on-lock-busy
// drift. Keeping the wiring here means those three callers can't diverge.
//
// Imports are dynamic so the pure `runExtractAtomsDrain` above stays cheap to
// import in unit tests (no db-lock / cycle / extract-atoms in the static graph).
//
// `LockUnavailableError` is NOT caught here — the pure loop's `withLock`
// (withRefreshingLock) throws it and it propagates to the caller, because each
// caller reports the busy-lock case differently (dream → exit 3;
// handler → `{ deferred: true }`). That matches the contract documented on
// `ExtractAtomsDrainDeps.withLock`.

export interface DrainForSourceOpts {
  /**
   * The RESOLVED source id, or `undefined` for the legacy unscoped cycle.
   * `undefined` → `cycleLockIdFor(undefined)` = the bare `gbrain-cycle` lock the
   * unscoped routine cycle holds; a real id → `gbrain-cycle:<id>`. Either way the
   * drain and the routine cycle for THIS source genuinely contend (Codex #9).
   * The extraction/backlog source is `sourceId ?? 'default'`.
   */
  sourceId: string | undefined;
  /** Wallclock budget in seconds. */
  windowSeconds: number;
  /** Brain checkout dir, threaded to `runPhaseExtractAtoms` (optional — DB-only ok). */
  brainDir?: string;
  /** Hard batch cap (belt-and-suspenders). */
  maxBatches?: number;
  /** Optional per-batch progress sink (stderr line in dream; job progress in the handler). */
  onBatch?: ExtractAtomsDrainDeps['onBatch'];
  /** Optional caller cancellation, threaded from the Minion job. */
  abortSignal?: AbortSignal;
}

export async function runExtractAtomsDrainForSource(
  engine: BrainEngine,
  opts: DrainForSourceOpts,
): Promise<ExtractAtomsDrainResult> {
  const { withRefreshingLock } = await import('../db-lock.ts');
  const { runPhaseExtractAtoms, countExtractAtomsBacklog } = await import('./extract-atoms.ts');
  const { cycleLockIdFor } = await import('../cycle.ts');

  const extractionSourceId = opts.sourceId ?? 'default';
  const lockId = cycleLockIdFor(opts.sourceId);
  const runId = `${crypto.randomUUID().replace(/-/g, '')}-atoms-drain`;
  const { writeReceipt } = await import('../extract/receipt-writer.ts');
  const { upsertExtractRollup } = await import('../extract/rollup-writer.ts');

  return runExtractAtomsDrain(
    {
      withLock: (work) => withRefreshingLock(engine, lockId, work, { ttlMinutes: 5 }),
      runBatch: async (abortSignal) => {
        const r = await runPhaseExtractAtoms(engine, {
          sourceId: extractionSourceId, dryRun: false, brainDir: opts.brainDir, abortSignal,
          runId, suppressTerminalReceipt: true,
        });
        const d = (r.details ?? {}) as Record<string, unknown>;
        return {
          extracted: Number(d.atoms_extracted ?? 0),
          skipped: Number(d.duplicates_skipped ?? 0),
          estimatedSpendUsd: Number(d.estimated_spend_usd ?? 0),
          modelIds: Array.isArray(d.model_ids) ? d.model_ids.filter((id): id is string => typeof id === 'string') : undefined,
          modelIdentityComplete: d.model_identity_complete !== false,
          terminalReason: typeof d.reason === 'string' ? d.reason : undefined,
        };
      },
      countRemaining: () => countExtractAtomsBacklog(engine, extractionSourceId),
      now: Date.now,
      onBatch: opts.onBatch,
      finalize: async (facts) => {
        let rollupWriteError: string | undefined;
        try {
          await upsertExtractRollup(engine, {
            kind: 'atoms', source_id: extractionSourceId, cost_delta: facts.estimatedSpendUsd,
            round_completed_delta: facts.status === 'ok' ? 1 : 0,
            halt_delta: facts.status === 'warn' ? 1 : 0,
          });
        } catch (error) {
          rollupWriteError = error instanceof Error ? error.message : String(error);
          console.error(`[extract_atoms_drain] rollup finalization failed: ${rollupWriteError}`);
          facts.status = 'warn';
        }

        try {
          await writeReceipt(engine, {
            kind: 'atoms', source_id: extractionSourceId, run_id: runId, round: 'single',
            extracted_at: new Date().toISOString(), total_rows: facts.extracted,
            cost_usd: facts.estimatedSpendUsd,
            ...(facts.modelIds && { model_ids: facts.modelIds }),
            ...(facts.modelIds?.length === 1 && { model_id: facts.modelIds[0] }),
            terminal_status: facts.status, terminal_reason: facts.terminalReason,
            summary: `Drain ${facts.terminalReason}: committed ${facts.extracted} atoms. Estimated spend: $${facts.estimatedSpendUsd.toFixed(4)}.`,
          });
          return rollupWriteError === undefined ? undefined : { rollupWriteError };
        } catch (error) {
          const receiptWriteError = error instanceof Error ? error.message : String(error);
          console.error(`[extract_atoms_drain] receipt finalization failed: ${receiptWriteError}`);
          return { receiptWriteError, ...(rollupWriteError === undefined ? {} : { rollupWriteError }) };
        }
      },
    },
    { windowMs: opts.windowSeconds * 1000, maxBatches: opts.maxBatches, abortSignal: opts.abortSignal },
  );
}

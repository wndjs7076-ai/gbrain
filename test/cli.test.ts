import { describe, test, expect } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ACTOR_CORRELATION_ENV,
  createActorEntryEvidenceEmitter,
  resolveStartupProcessRole,
} from '../src/cli.ts';
import { emitAdmittedAutopilotActor } from '../src/commands/autopilot.ts';
import { emitAdmittedMinionWorkerActor } from '../src/commands/jobs.ts';
import { ChildWorkerSupervisor } from '../src/core/minions/child-worker-supervisor.ts';
import { resolveEffectiveSelfUpgradeState } from '../src/core/self-upgrade.ts';

// Read cli.ts source for structural checks
const cliSource = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf-8');
const repoRoot = new URL('..', import.meta.url).pathname;

function isolatedEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.GBRAIN_DATABASE_URL;
  delete env.DATABASE_URL;
  env.GBRAIN_HOME = home;
  return env;
}

describe('CLI structure', () => {
  test('imports operations from operations.ts', () => {
    expect(cliSource).toContain("from './core/operations.ts'");
  });

  test('builds cliOps map from operations', () => {
    expect(cliSource).toContain('cliOps');
  });

  test('CLI_ONLY set contains expected commands', () => {
    expect(cliSource).toContain("'init'");
    expect(cliSource).toContain("'upgrade'");
    expect(cliSource).toContain("'import'");
    expect(cliSource).toContain("'export'");
    expect(cliSource).toContain("'embed'");
    expect(cliSource).toContain("'files'");
  });

  // v0.41.11 #1451 regression — `reindex` had a `case 'reindex':` handler
  // at src/cli.ts:1334 but was missing from CLI_ONLY, so the dispatcher
  // rejected `gbrain reindex` with "Unknown command: reindex" before the
  // handler ever ran. Cherry-picked from kylma-code-adjacent PR #1354.
  test('reindex is in CLI_ONLY (does not get "Unknown command")', () => {
    const onlyMatch = cliSource.match(/const CLI_ONLY = new Set\(\[([\s\S]*?)\]\)/);
    expect(onlyMatch).not.toBeNull();
    expect(onlyMatch![1]).toContain(`'reindex'`);
  });

  test('has formatResult function for CLI output', () => {
    expect(cliSource).toContain('function formatResult');
  });
});

describe('CLI version', () => {
  test('VERSION matches package.json', async () => {
    const { VERSION } = await import('../src/version.ts');
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
    expect(VERSION).toBe(pkg.version);
  });

  test('VERSION is a valid semver string', async () => {
    const { VERSION } = await import('../src/version.ts');
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('ask alias', () => {
  test('ask alias maps to query in source', () => {
    expect(cliSource).toContain("if (command === 'ask')");
    expect(cliSource).toContain("command = 'query'");
  });

  test('ask does NOT appear in --tools-json output', async () => {
    const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', '--tools-json'], {
      cwd: new URL('..', import.meta.url).pathname,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    const tools = JSON.parse(stdout);
    const names = tools.map((t: any) => t.name);
    expect(names).not.toContain('ask');
  });
});

describe('CLI dispatch integration', () => {
  test('--version outputs version', async () => {
    const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', '--version'], {
      cwd: new URL('..', import.meta.url).pathname,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    expect(stdout.trim()).toMatch(/^gbrain \d+\.\d+\.\d+/);
  });

  test('unknown command prints error and exits 1', async () => {
    const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'notacommand'], {
      cwd: new URL('..', import.meta.url).pathname,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    expect(stderr).toContain('Unknown command: notacommand');
    expect(exitCode).toBe(1);
  });

  test('per-command --help prints usage without DB connection', async () => {
    const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'get', '--help'], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(stdout).toContain('Usage: gbrain get');
    expect(exitCode).toBe(0);
  });

  test('upgrade --help prints usage without running upgrade', async () => {
    const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'upgrade', '--help'], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(stdout).toContain('Usage: gbrain upgrade');
    expect(exitCode).toBe(0);
  });

  test('sync --help prints sync-specific usage block without running sync (v0.37 D.4)', async () => {
    // v0.37 fix wave (Lane D.4 + CDX2-12): sync was added to
    // CLI_ONLY_SELF_HELP so `gbrain sync --help` reaches runSync's own
    // usage block (which lists --no-embed, the flag that didn't surface
    // anywhere pre-fix). Pre-fix the generic CLI-only short-circuit
    // printed a header but never mentioned --no-embed.
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-help-'));
    try {
      const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'sync', '--help'], {
        cwd: repoRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        env: isolatedEnv(home),
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      expect(stdout).toContain('Usage: gbrain sync');
      // D.4 regression: the user-visible flag that the bug report wanted
      // surfaced. Pre-v0.37 this string was unreachable.
      expect(stdout).toContain('--no-embed');
      // Sync must NOT actually run (no engine bind, no init).
      expect(stdout).not.toContain('Already up to date.');
      expect(stderr).not.toContain('Already up to date.');
      expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(false);
      expect(exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('doctor --help short-circuits CLI-only dispatch without diagnostics', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-help-'));
    try {
      const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'doctor', '--help'], {
        cwd: repoRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        env: isolatedEnv(home),
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      expect(stdout).toContain('Usage: gbrain doctor');
      expect(stdout).not.toContain('resolver_health');
      expect(stderr).not.toContain('No brain configured');
      expect(exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('init --help short-circuits CLI-only dispatch without writing config', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-help-'));
    try {
      const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'init', '--help'], {
        cwd: repoRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        env: isolatedEnv(home),
      });
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      expect(stdout).toContain('Usage: gbrain init');
      expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(false);
      expect(exitCode).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--help prints global help', async () => {
    const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', '--help'], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(stdout).toContain('USAGE');
    expect(stdout).toContain('gbrain <command>');
    expect(exitCode).toBe(0);
  });
  test('startup evidence is structured stderr, role-aware, redacted, and leaves JSON stdout parseable', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cli-startup-'));
    try {
      const env = isolatedEnv(home);
      env.GBRAIN_SELF_UPGRADE_MODE = 'off';
      env.GBRAIN_SENSITIVE_TEST_VALUE = 'do-not-emit';
      const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', '--tools-json'], {
        cwd: repoRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        env,
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(0);

      expect(Array.isArray(JSON.parse(stdout))).toBe(true);
      const evidence = JSON.parse(stderr.trim());
      expect(evidence).toEqual({
        event: 'gbrain.startup',
        pid: expect.any(Number),
        process_role: 'direct-cli',
        self_upgrade: { mode: 'off', provenance: 'env' },
      });
      expect(stderr).not.toContain('do-not-emit');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  test('admitted actor callbacks propagate correlation through direct and tini workers without leaking output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-actor-harness-'));
    const parentStderr: string[] = [];
    const workerStderr: string[] = [];
    const stdout: string[] = [];
    const sensitive = 'do-not-emit';
    const parent = createActorEntryEvidenceEmitter({
      env: { GBRAIN_SENSITIVE_TEST_VALUE: sensitive },
      pid: 4101,
      ppid: 4001,
      write: (line) => parentStderr.push(line),
      resolveSelfUpgradeState: () => resolveEffectiveSelfUpgradeState(
        { self_upgrade: { mode: 'off' } },
        {},
      ),
    });

    try {
      // Rejection happens before the admission callback, so it cannot claim an actor.
      expect(emitAdmittedAutopilotActor(false, {
        emitActorEntryEvidence: parent,
      })).toBeUndefined();
      expect(parentStderr).toEqual([]);

      const correlationId = emitAdmittedAutopilotActor(true, {
        emitActorEntryEvidence: parent,
      });
      expect(correlationId).toMatch(/^[a-f0-9-]{36}$/i);

      const workerScript = join(root, 'worker.sh');
      const tiniScript = join(root, 'tini.sh');
      writeFileSync(workerScript, [
        '#!/bin/sh',
        'printf "%s|%s\\n" "$GBRAIN_ACTOR_CORRELATION_ID" "$GBRAIN_SELF_UPGRADE_MODE" > "$GBRAIN_ACTOR_TEST_OUTPUT"',
      ].join('\n'));
      writeFileSync(tiniScript, [
        '#!/bin/sh',
        '[ "$1" = "--" ] || exit 2',
        'shift',
        'exec "$@"',
      ].join('\n'));
      chmodSync(workerScript, 0o755);
      chmodSync(tiniScript, 0o755);

      for (const [shape, tiniPath] of [['direct', ''], ['tini', tiniScript]] as const) {
        const outputPath = join(root, `${shape}.txt`);
        let stopping = false;
        const supervisor = new ChildWorkerSupervisor({
          cliPath: workerScript,
          args: [],
          env: {
            GBRAIN_ACTOR_TEST_OUTPUT: outputPath,
            GBRAIN_SELF_UPGRADE_MODE: 'auto',
            GBRAIN_SENSITIVE_TEST_VALUE: sensitive,
          },
          correlationId,
          _tiniPath: tiniPath,
          maxCrashes: 1,
          isStopping: () => stopping,
          onMaxCrashesExceeded: () => {
            stopping = true;
          },
          onEvent: (event) => {
            if (event.kind === 'worker_exited') stopping = true;
          },
        });
        await supervisor.run();
        expect(readFileSync(outputPath, 'utf8').trim()).toBe(`${correlationId}|auto`);
      }

      const worker = createActorEntryEvidenceEmitter({
        env: {
          [ACTOR_CORRELATION_ENV]: correlationId!,
          GBRAIN_SELF_UPGRADE_MODE: 'auto',
          GBRAIN_SENSITIVE_TEST_VALUE: sensitive,
        },
        pid: 4102,
        ppid: 9999, // tini may be the worker's parent; correlation must not depend on it.
        write: (line) => workerStderr.push(line),
        resolveSelfUpgradeState: () => resolveEffectiveSelfUpgradeState(
          { self_upgrade: { mode: 'off' } },
          { GBRAIN_SELF_UPGRADE_MODE: 'auto' },
        ),
      });
      emitAdmittedMinionWorkerActor({ emitActorEntryEvidence: worker });

      const parentEvidence = JSON.parse(parentStderr.join(''));
      const workerEvidence = JSON.parse(workerStderr.join(''));
      expect(parentEvidence).toEqual({
        event: 'gbrain.actor-entered',
        pid: 4101,
        ppid: 4001,
        process_role: 'autopilot-parent',
        correlation_id: correlationId,
        self_upgrade: { mode: 'off', provenance: 'config' },
      });
      expect(workerEvidence).toEqual({
        event: 'gbrain.actor-entered',
        pid: 4102,
        ppid: 9999,
        process_role: 'minion-worker',
        correlation_id: correlationId,
        self_upgrade: { mode: 'auto', provenance: 'env' },
      });
      expect(stdout).toEqual([]);
      expect(parentStderr.join('') + workerStderr.join('')).not.toContain(sensitive);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('startup evidence never infers a daemon role from argv', () => {
    expect(resolveStartupProcessRole(['autopilot'])).toBe('direct-cli');
    expect(resolveStartupProcessRole(['jobs', 'work'])).toBe('direct-cli');
    expect(resolveStartupProcessRole(['doctor'])).toBe('direct-cli');
  });

  test('--tools-json outputs valid JSON with operations', async () => {
    const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', '--tools-json'], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    const tools = JSON.parse(stdout);
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThanOrEqual(30);
    expect(tools[0]).toHaveProperty('name');
    expect(tools[0]).toHaveProperty('description');
    expect(tools[0]).toHaveProperty('parameters');
  });
});

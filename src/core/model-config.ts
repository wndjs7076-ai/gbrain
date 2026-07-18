/**
 * v0.28: Unified model configuration.
 *
 * One resolver replaces every hardcoded `claude-*-X` string + every per-phase
 * `dream.<phase>.model` config key. Hierarchy (highest precedence first):
 *
 *   1. CLI flag (--model)
 *   2. New-key config (e.g. models.dream.synthesize)
 *   3. Old-key config (deprecated dream.synthesize.model, dream.patterns.model)
 *      — read with stderr deprecation warning, one-per-process
 *   4. Global default (models.default)
 *   5. Env var (process.env[envVar] or GBRAIN_MODEL)
 *   6. Hardcoded fallback (caller-supplied)
 *
 * Aliases (`opus`, `sonnet`, `haiku`, `gemini`, `gpt`) resolve at the end so any
 * tier can use a short name. Unknown alias passes through unchanged so users can
 * pass full provider IDs without registering aliases.
 *
 * Per Codex P1 #11: deprecated keys are honored but stderr-warn once per process
 * AND lose to new-key config when both are set.
 */

import type { BrainEngine } from './engine.ts';
import { splitProviderModelId } from './model-id.ts';

export type ModelTier = 'utility' | 'reasoning' | 'deep' | 'subagent';

export interface ResolveModelOpts {
  /** CLI flag value (e.g. `--model opus` → 'opus'). Highest precedence. */
  cliFlag?: string;
  /** New-key config name (e.g. 'models.dream.synthesize'). */
  configKey?: string;
  /** Deprecated old-key config name (e.g. 'dream.synthesize.model'). */
  deprecatedConfigKey?: string;
  /** Env var to consult after global default. Defaults to `GBRAIN_MODEL`. */
  envVar?: string;
  /**
   * Tier classification (v0.31.12). Looked up after `models.default` and
   * before the env var. Routing groups: `utility` (haiku-class, classification
   * + expansion + verdict), `reasoning` (sonnet-class, default chat +
   * synthesis + fact extraction), `deep` (opus-class, expensive reasoning),
   * subagent (multi-turn tool loop — selected models are preserved and
   * admitted by the shared subagent admission gate).
   */
  tier?: ModelTier;
  /** Hardcoded last-resort fallback. */
  fallback: string;
}

/** Default aliases shipped in code. Users override via `models.aliases.<name>` config.
 *  Values include the `provider:` prefix so resolved model strings always
 *  carry an explicit provider — required by the v0.40.8+ subagent queue's
 *  classifyCapabilities() validation. Bare model ids (e.g. `claude-opus-4-7`)
 *  cause `resolveRecipe()` to throw "unknown provider" and the queue rejects
 *  the submit. */
export const DEFAULT_ALIASES: Record<string, string> = {
  opus:   'anthropic:claude-opus-4-7',
  sonnet: 'anthropic:claude-sonnet-4-6',
  haiku:  'anthropic:claude-haiku-4-5-20251001',
  gemini: 'google:gemini-3-pro',
  gpt:    'openai:gpt-5',
};

/**
 * `subagent` defaults to Sonnet only when no configured source is selected;
 * explicit selections are preserved for shared admission diagnostics.
 *
 * Users override via `gbrain config set models.tier.<tier> <model>`.
 */
export const TIER_DEFAULTS: Record<ModelTier, string> = {
  utility:   'anthropic:claude-haiku-4-5-20251001',
  reasoning: 'anthropic:claude-sonnet-4-6',
  deep:      'anthropic:claude-opus-4-7',
  subagent:  'anthropic:claude-sonnet-4-6',
};
export interface ResolvedSubagentModel {
  model: string;
  source: 'models.subagent' | 'models.default' | 'models.tier.subagent' | 'env:GBRAIN_MODEL' | 'TIER_DEFAULTS.subagent';
}

/**
 * Resolve the canonical subagent model chain without capability fallback.
 * Callers must reject an unusable selected model rather than silently
 * substituting a provider, so queueing and dispatch preserve the same contract.
 */
export async function resolveSubagentModel(engine: BrainEngine | null): Promise<ResolvedSubagentModel> {
  const configuredSources: Array<readonly [ResolvedSubagentModel['source'], string]> = [
    ['models.subagent', 'models.subagent'],
    ['models.default', 'models.default'],
    ['models.tier.subagent', 'models.tier.subagent'],
  ];
  if (engine) {
    for (const [source, key] of configuredSources) {
      const value = await engine.getConfig(key);
      if (value?.trim()) {
        return { model: await resolveAlias(engine, value.trim()), source };
      }
    }
  }
  const env = process.env.GBRAIN_MODEL;
  if (env?.trim()) {
    return { model: await resolveAlias(engine, env.trim()), source: 'env:GBRAIN_MODEL' };
  }
  return {
    model: await resolveAlias(engine, TIER_DEFAULTS.subagent),
    source: 'TIER_DEFAULTS.subagent',
  };
}

/**
 * Return whether a resolved provider/model identity uses Anthropic.
 *
 * The shared admission evaluator uses this only to select the legacy
 * Anthropic route when the gateway loop is disabled. It never substitutes
 * or falls back to another model.
 */
export function isAnthropicProvider(modelString: string): boolean {
  if (!modelString) return false;
  // v0.41.21.0: route through splitProviderModelId so slash form
  // (`anthropic/claude-sonnet-4-6`) also classifies as Anthropic.
  // Pre-fix the inline `:`-only split silently returned false for slash
  // form → subagent guard bypass → silent fallback to TIER_DEFAULTS.
  const { provider, model } = splitProviderModelId(modelString);
  if (provider !== null) {
    return provider.trim().toLowerCase() === 'anthropic';
  }
  // Bare model id (no separator): known Anthropic models start with `claude-`.
  // Conservative: we'd rather warn-on-Anthropic-typo than silently route
  // gpt-5 to the subagent loop.
  return model.toLowerCase().startsWith('claude-');
}


// Module-level set of deprecated config keys we've already warned about.
// Reset on process restart; one warning per (key, process) per Codex P1 #11.
const _deprecationWarningsEmitted = new Set<string>();

function emitDeprecationWarning(oldKey: string, newKey: string, ignored: boolean): void {
  if (_deprecationWarningsEmitted.has(oldKey)) return;
  _deprecationWarningsEmitted.add(oldKey);
  if (ignored) {
    process.stderr.write(
      `[models] deprecated config "${oldKey}" ignored; "${newKey}" is set and wins. ` +
      `Remove "${oldKey}" from your config in v0.30.\n`,
    );
  } else {
    process.stderr.write(
      `[models] deprecated config "${oldKey}" honored; rename to "${newKey}" before v0.30.\n`,
    );
  }
}

/**
 * Resolve a model name through the 6-tier precedence chain. Async because it
 * reads config from the engine. Pass `engine: null` for callsites that don't
 * have an engine (rare; usually CLI bootstrap before connect).
 */
export async function resolveModel(
  engine: BrainEngine | null,
  opts: ResolveModelOpts,
): Promise<string> {
  const envVar = opts.envVar ?? 'GBRAIN_MODEL';

  // 1. CLI flag wins
  if (opts.cliFlag && opts.cliFlag.trim()) {
    return await resolveAlias(engine, opts.cliFlag.trim());
  }

  if (engine) {
    // 2. New-key config
    if (opts.configKey) {
      const v = await engine.getConfig(opts.configKey);
      if (v && v.trim()) {
        // If a deprecated key is also set, warn that it's being ignored.
        if (opts.deprecatedConfigKey) {
          const old = await engine.getConfig(opts.deprecatedConfigKey);
          if (old && old.trim()) {
            emitDeprecationWarning(opts.deprecatedConfigKey, opts.configKey, /*ignored=*/ true);
          }
        }
        return await resolveAlias(engine, v.trim());
      }
    }

    // 3. Old-key (deprecated) config
    if (opts.deprecatedConfigKey) {
      const v = await engine.getConfig(opts.deprecatedConfigKey);
      if (v && v.trim()) {
        emitDeprecationWarning(opts.deprecatedConfigKey, opts.configKey ?? '<no replacement>', /*ignored=*/ false);
        return await resolveAlias(engine, v.trim());
      }
    }

    // 4. Global default
    const def = await engine.getConfig('models.default');
    if (def && def.trim()) {
      return await resolveAlias(engine, def.trim());
    }

    // 5. Tier override (v0.31.12)
    if (opts.tier) {
      const tierVal = await engine.getConfig(`models.tier.${opts.tier}`);
      if (tierVal && tierVal.trim()) {
        return await resolveAlias(engine, tierVal.trim());
      }
    }
  }

  // 6. Env var
  const env = process.env[envVar];
  if (env && env.trim()) {
    return await resolveAlias(engine, env.trim());
  }

  // 7. Tier default (v0.31.12 — when no override beats us, the tier's
  //    canonical model wins over caller-supplied fallback)
  if (opts.tier && TIER_DEFAULTS[opts.tier]) {
    return await resolveAlias(engine, TIER_DEFAULTS[opts.tier]);
  }

  // 8. Hardcoded fallback (caller-supplied)
  return await resolveAlias(engine, opts.fallback);
}


/**
 * Resolve a name (possibly an alias) to its full provider model id. Order:
 *   1. User-defined alias via `models.aliases.<name>` config
 *   2. DEFAULT_ALIASES map
 *   3. Pass-through (treat as already-full model id)
 *
 * Cycles in user-defined aliases are broken at depth 2 — if `opus` aliases
 * to `super-opus` which aliases to `opus`, we return `super-opus` and stop.
 */
export async function resolveAlias(
  engine: BrainEngine | null,
  name: string,
  depth = 0,
): Promise<string> {
  if (depth > 2) return name; // cycle break
  if (engine) {
    const userAlias = await engine.getConfig(`models.aliases.${name}`);
    if (userAlias && userAlias.trim() && userAlias.trim() !== name) {
      return await resolveAlias(engine, userAlias.trim(), depth + 1);
    }
  }
  if (name in DEFAULT_ALIASES) {
    const next = DEFAULT_ALIASES[name];
    if (next && next !== name) return await resolveAlias(engine, next, depth + 1);
  }
  return name;
}

/** Test-only helper: clear the deprecation-warning memo so tests re-emit. */
export function _resetDeprecationWarningsForTest(): void {
  _deprecationWarningsEmitted.clear();
}

import type { GBrainConfig } from './config.ts';
import type { BrainEngine } from './engine.ts';
import type { PolicyAwareHealth } from './types.ts';
import {
  compileHealthPolicy,
  type CompiledHealthPolicy,
  type HealthPolicyScope,
  type HealthPolicyPackInput,
} from './schema-pack/health-policy.ts';
import { loadActivePack } from './schema-pack/load-active.ts';
import { UnknownPackError } from './schema-pack/registry.ts';

function normalizeScope(scope?: HealthPolicyScope): HealthPolicyScope | undefined {
  const raw = scope?.sourceIds ?? (scope?.sourceId ? [scope.sourceId] : undefined);
  if (!raw) return undefined;
  const sourceIds = [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.length > 0))].sort();
  return { sourceIds };
}

function errorCode(error: unknown): 'pack_unavailable' | 'pack_invalid' {
  return error instanceof UnknownPackError ? 'pack_unavailable' : 'pack_invalid';
}
async function readConfig(
  engine: Pick<BrainEngine, 'getConfig'>,
  key: string,
): Promise<string | null> {
  try {
    return await engine.getConfig(key);
  } catch {
    return null;
  }
}

export async function resolveCompiledHealthPolicy(
  engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  input: { cfg: GBrainConfig | null; remote: boolean; scope?: HealthPolicyScope },
): Promise<CompiledHealthPolicy> {
  const scope = normalizeScope(input.scope);
  const sourceIds = scope?.sourceIds ?? (await engine.executeRaw<{ source_id: string }>(
    'SELECT DISTINCT source_id FROM pages ORDER BY source_id',
  )).map((row) => row.source_id).filter(Boolean);
  const brainPack = await readConfig(engine, 'schema_pack');
  const sourcePacks = await Promise.all(sourceIds.map(async (sourceId) => [
    sourceId,
    await readConfig(engine, `schema_pack.source.${sourceId}`),
  ] as const));
  const perSource = new Map(sourcePacks.filter(([, value]) => value).map(([id, value]) => [id, value!]));
  const inputs: HealthPolicyPackInput[] = [];
  const manifests = new Map<string, Awaited<ReturnType<typeof loadActivePack>>>();
  for (const sourceId of sourceIds) {
    try {
      const pack = await loadActivePack({
        cfg: input.cfg,
        remote: input.remote,
        sourceId,
        perSourceDb: perSource,
        dbConfig: brainPack ?? undefined,
      });
      const cached = manifests.get(pack.identity) ?? pack;
      manifests.set(pack.identity, cached);
      inputs.push({ source_id: sourceId, manifest: cached.manifest, identity: cached.identity });
    } catch (error) {
      inputs.push({ source_id: sourceId, error: errorCode(error) });
    }
  }
  return compileHealthPolicy(inputs);
}

export async function getPolicyAwareHealth(
  engine: BrainEngine,
  input: { cfg: GBrainConfig | null; remote: boolean; scope?: HealthPolicyScope },
): Promise<PolicyAwareHealth> {
  const scope = normalizeScope(input.scope);
  const policy = await resolveCompiledHealthPolicy(engine, input);
  return engine.getPolicyAwareHealth({ scope, policy });
}

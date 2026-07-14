import type { GBrainConfig } from './config.ts';
import { normalizeHealthScope, type BrainEngine } from './engine.ts';
import type { PolicyAwareHealth } from './types.ts';
import {
  compileHealthPolicy,
  type CompiledHealthPolicy,
  type HealthPolicyScope,
  type HealthPolicyPackInput,
} from './schema-pack/health-policy.ts';
import { loadActivePack } from './schema-pack/load-active.ts';
import { AliasCycleError, AliasDepthExceededError } from './schema-pack/closure.ts';
import { SchemaPackLoaderError } from './schema-pack/loader.ts';
import { SchemaPackManifestError } from './schema-pack/manifest-v1.ts';
import { ExtendsChainTooDeepError, UnknownPackError } from './schema-pack/registry.ts';

function errorCode(error: unknown): 'pack_unavailable' | 'pack_invalid' | undefined {
  if (error instanceof UnknownPackError) return 'pack_unavailable';
  if (error instanceof SchemaPackLoaderError) {
    return error.code === 'FILE_NOT_FOUND' ? 'pack_unavailable' : 'pack_invalid';
  }
  if (
    error instanceof SchemaPackManifestError
    || error instanceof ExtendsChainTooDeepError
    || error instanceof AliasCycleError
    || error instanceof AliasDepthExceededError
  ) {
    return 'pack_invalid';
  }
  return undefined;
}

export async function resolveCompiledHealthPolicy(
  engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  input: { cfg: GBrainConfig | null; remote: boolean; scope?: HealthPolicyScope },
): Promise<CompiledHealthPolicy> {
  const scope = normalizeHealthScope(input.scope);
  const sourceIds = scope?.sourceIds ?? (await engine.executeRaw<{ source_id: string }>(
    'SELECT DISTINCT source_id FROM pages ORDER BY source_id',
  )).map((row) => row.source_id).filter(Boolean);
  const brainPack = await engine.getConfig('schema_pack');
  const sourcePacks = await Promise.all(sourceIds.map(async (sourceId) => [
    sourceId,
    await engine.getConfig(`schema_pack.source.${sourceId}`),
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
      const code = errorCode(error);
      if (!code) throw error;
      inputs.push({ source_id: sourceId, error: code });
    }
  }
  return compileHealthPolicy(inputs);
}

export async function getPolicyAwareHealth(
  engine: BrainEngine,
  input: { cfg: GBrainConfig | null; remote: boolean; scope?: HealthPolicyScope },
): Promise<PolicyAwareHealth> {
  const scope = normalizeHealthScope(input.scope);
  const policy = await resolveCompiledHealthPolicy(engine, { ...input, scope });
  return engine.getPolicyAwareHealth({ scope, policy });
}

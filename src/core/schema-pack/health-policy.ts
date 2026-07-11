import { HealthPolicySchema, type HealthPolicy, type SchemaPackManifest } from './manifest-v1.ts';
export type HealthPolicyRole = HealthPolicy['role'];

export type HealthPolicyBinding = {
  source_id: string;
  type: string;
  role: HealthPolicyRole;
  link_expected: boolean;
  timeline_expected: boolean;
};

export type HealthPolicyScope = {
  sourceId?: string;
  sourceIds?: string[];
};

export type CompiledHealthPolicy = {
  schema_version: 1;
  bindings: ReadonlyArray<HealthPolicyBinding>;
  metadata: {
    resolution: 'pack' | 'fallback';
    pack_identities: ReadonlyArray<string>;
    fallback_source_ids: ReadonlyArray<string>;
    errors: ReadonlyArray<{
      source_id: string;
      code: 'pack_unavailable' | 'pack_invalid';
    }>;
  };
};

export type HealthPolicyPackInput = {
  source_id: string;
  manifest?: SchemaPackManifest;
  identity?: string;
  error?: 'pack_unavailable' | 'pack_invalid';
};

const DEFAULT_KNOWLEDGE_POLICY: HealthPolicy = {
  role: 'knowledge',
  link_expected: true,
  timeline_expected: false,
};
const SOURCE_FALLBACK_TYPES = new Set(['source', 'source-material']);

/** The only role fallback: exact type names, never slugs, prefixes, or source IDs. */
export function fallbackHealthPolicy(type: string): HealthPolicy {
  if (SOURCE_FALLBACK_TYPES.has(type)) {
    return { role: 'source', link_expected: false, timeline_expected: false };
  }
  return { ...DEFAULT_KNOWLEDGE_POLICY };
}

export function classifyHealthPolicy(
  type: string,
  explicit?: HealthPolicy,
): HealthPolicy {
  return explicit ? HealthPolicySchema.parse(explicit) : fallbackHealthPolicy(type);
}

/** Compile sorted, source-scoped bindings from effective pack manifests. */
export function compileHealthPolicy(inputs: ReadonlyArray<HealthPolicyPackInput>): CompiledHealthPolicy {
  const bindings = new Map<string, HealthPolicyBinding>();
  const identities = new Set<string>();
  const fallbackSources = new Set<string>();
  const errors = new Map<string, { source_id: string; code: 'pack_unavailable' | 'pack_invalid' }>();

  for (const input of inputs) {
    if (input.identity) identities.add(input.identity);
    if (!input.manifest || input.error) {
      fallbackSources.add(input.source_id);
      if (input.error) errors.set(input.source_id, { source_id: input.source_id, code: input.error });
      continue;
    }
    for (const pageType of input.manifest.page_types) {
      const policy = classifyHealthPolicy(pageType.name, pageType.health_policy);
      bindings.set(`${input.source_id}\u0000${pageType.name}`, {
        source_id: input.source_id,
        type: pageType.name,
        ...policy,
      });
    }
  }

  const sortedBindings = [...bindings.values()].sort((a, b) =>
    a.source_id.localeCompare(b.source_id) || a.type.localeCompare(b.type));
  return {
    schema_version: 1,
    bindings: sortedBindings,
    metadata: {
      resolution: fallbackSources.size > 0 ? 'fallback' : 'pack',
      pack_identities: [...identities].sort(),
      fallback_source_ids: [...fallbackSources].sort(),
      errors: [...errors.values()].sort((a, b) => a.source_id.localeCompare(b.source_id)),
    },
  };
}

export const compileEffectiveHealthPolicy = compileHealthPolicy;
export function resolveHealthPolicyForType(
  compiled: CompiledHealthPolicy,
  sourceId: string,
  type: string,
): HealthPolicy {
  const binding = compiled.bindings.find(
    (candidate) => candidate.source_id === sourceId && candidate.type === type,
  );
  if (binding) {
    return {
      role: binding.role,
      link_expected: binding.link_expected,
      timeline_expected: binding.timeline_expected,
    };
  }
  return fallbackHealthPolicy(type);
}

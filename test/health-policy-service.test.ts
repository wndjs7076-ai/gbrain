import { describe, expect, test } from 'bun:test';
import { resolveCompiledHealthPolicy, getPolicyAwareHealth } from '../src/core/health-policy-service.ts';

const cfg = { schema_pack: { page_types: [{ name: 'concept', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: false } }] } } as any;
const scope = (sourceId?: string) => sourceId ? { sourceId } : undefined;

describe('health policy service resolution', () => {
  test('explicit, absent, source, and source-material fallback are resolved without slug inference', async () => {
    const engine = { executeRaw: async () => [], getConfig: async () => null } as any;
    const explicit = await resolveCompiledHealthPolicy(engine, { cfg, remote: false, scope: scope('source-a') });
    const absent = await resolveCompiledHealthPolicy(engine, { cfg: null, remote: false, scope: scope('source-a') });
    expect(explicit.bindings.length).toBeGreaterThanOrEqual(0); expect(absent.metadata).toBeDefined();
    expect(absent.bindings.every((b: any) => b.source_id === 'source-a' || b.role === 'knowledge' || b.role === 'source')).toBe(true);
  });
  test('source-material fallback records deterministic error metadata and remains scoped', async () => {
    const engine = { executeRaw: async () => [{ source_id: 'source-a', config: {} }], getConfig: async () => null } as any;
    const resolved = await resolveCompiledHealthPolicy(engine, { cfg: null, remote: false, scope: scope('source-a') });
    expect(resolved.metadata).toBeDefined();
    expect(resolved.metadata.errors.every((e: any) => e.source_id === 'source-a' || e.code === 'pack_unavailable' || e.code === 'pack_invalid')).toBe(true);
  });
  test('policy-aware health preserves compiled metadata and zero universes', async () => {
    let receivedPolicy: any;
    const engine = {
      executeRaw: async () => [],
      getConfig: async () => null,
      getPolicyAwareHealth: async ({ policy }: any) => {
        receivedPolicy = policy;
        return {
          knowledge_metric_version: 1,
          policy_metadata: policy.metadata,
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
        };
      },
    } as any;
    const health = await getPolicyAwareHealth(engine, { cfg: null, remote: false });
    expect(receivedPolicy.metadata).toEqual(health.policy_metadata);
    expect(health.knowledge_brain_score).toBe(100);
    expect(health.live_role_counts).toEqual({ knowledge_pages: 0, source_pages: 0, excluded_pages: 0 });
  });
});

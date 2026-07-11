import { describe, expect, test } from 'bun:test';
import { compileHealthPolicy, classifyHealthPolicy, type HealthPolicyBinding, type HealthPolicyPackInput } from '../src/core/schema-pack/health-policy.ts';

const pack = (source_id: string, page_types: any[], extra: Partial<HealthPolicyPackInput> = {}): HealthPolicyPackInput => ({ source_id, manifest: { page_types } as any, ...extra });

describe('schema-pack health policy contract', () => {
  test('explicit policy compiles deterministically', () => {
    const input = [pack('source-a', [{ name: 'concept', health_policy: { role: 'knowledge', link_expected: true, timeline_expected: false } }], { identity: 'pack-a@1' }), pack('source-b', [{ name: 'note', health_policy: { role: 'source', link_expected: false, timeline_expected: false } }], { identity: 'pack-b@1' })];
    const first = compileHealthPolicy(input);
    expect(first).toEqual(compileHealthPolicy(structuredClone(input)));
    expect(first.bindings.map((b: HealthPolicyBinding) => b.source_id)).toEqual(['source-a', 'source-b']);
    expect(first.metadata.pack_identities).toEqual(['pack-a@1', 'pack-b@1']);
  });

  test('strict invariants reject malformed roles and preserve sorted error metadata', () => {
    expect(() => compileHealthPolicy([pack('source-a', [{ name: 'concept', health_policy: { role: 'invalid' } }])])).toThrow();
    const compiled = compileHealthPolicy([pack('zeta', [], { error: 'pack_invalid' }), pack('alpha', [], { error: 'pack_unavailable' })]);
    expect(compiled.metadata.fallback_source_ids).toEqual(['alpha', 'zeta']);
    expect(compiled.metadata.errors).toEqual([{ source_id: 'alpha', code: 'pack_unavailable' }, { source_id: 'zeta', code: 'pack_invalid' }]);
  });

  test('explicit, absent, source, and source-material fallback is type-based only', () => {
    expect(classifyHealthPolicy('note', { role: 'excluded', link_expected: false, timeline_expected: false })).toEqual({ role: 'excluded', link_expected: false, timeline_expected: false });
    expect(classifyHealthPolicy('note')).toEqual({ role: 'knowledge', link_expected: true, timeline_expected: false });
    expect(classifyHealthPolicy('source')).toEqual({ role: 'source', link_expected: false, timeline_expected: false });
    expect(classifyHealthPolicy('source-material')).toEqual({ role: 'source', link_expected: false, timeline_expected: false });
    expect(classifyHealthPolicy('source-a')).toEqual({ role: 'knowledge', link_expected: true, timeline_expected: false });
    expect(classifyHealthPolicy('root/source-a')).toEqual({ role: 'knowledge', link_expected: true, timeline_expected: false });
  });

  test('bindings sort by source scope then type; source_id never changes role', () => {
    const compiled = compileHealthPolicy([pack('zeta', [{ name: 'note' }]), pack('alpha', [{ name: 'source-material' }])]);
    expect(compiled.bindings.map((b: HealthPolicyBinding) => [b.source_id, b.type])).toEqual([['alpha', 'source-material'], ['zeta', 'note']]);
    expect(compiled.bindings.every(b => b.role === 'source' || b.role === 'knowledge')).toBe(true);
  });
});

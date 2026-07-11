/**
 * advisor/collect-usage-shape.ts — brain health vs usage.
 *
 * Reads getStats + getHealth (both engine-parity-pinned). Surfaces the
 * highest-leverage health gaps: low embedding coverage (search is degraded),
 * orphan pages (knowledge not connected), and a low composite brain_score.
 *
 * Perf note (eng-review): getHealth runs the orphan/dead-link scan — heavier
 * than getStats. The advisor calls it on explicit `gbrain advisor` / weekly
 * cron; the sync-cadence path uses getStats only (commands/advisor.ts /
 * the sync hook decide which collectors to run).
 */

import type { AdvisorCollector, AdvisorFinding } from './types.ts';

export const collectUsageShape: AdvisorCollector = {
  id: 'usage-shape',
  collect: async (ctx) => {
    const findings: AdvisorFinding[] = [];

    let pageCount = 0;
    try {
      const stats = await ctx.engine.getStats();
      pageCount = stats.page_count;
    } catch {
      return []; // no stats → empty brain or unreachable; nothing to advise
    }
    if (pageCount === 0) return [];

    try {
      const health = await ctx.engine.getHealth();
      const knowledgeScore = (health as any).knowledge_brain_score;
      const knowledgeIslands = (health as any).knowledge_island_pages;
      const sourceIslands = (health as any).source_island_pages;
      if (knowledgeScore !== undefined && knowledgeScore < 70) {
        findings.push({
          id: 'knowledge_health',
          severity: 'warn',
          title: `Knowledge health score is ${knowledgeScore}/100.`,
          detail: `${knowledgeIslands ?? 0} knowledge page${knowledgeIslands === 1 ? '' : 's'} is islanded.`,
          fix: { command_argv: ['gbrain', 'doctor'] },
          collector: 'usage-shape',
          ask_user: true,
        });
      }
      if (sourceIslands > 0) {
        findings.push({
          id: 'source_islands_info',
          severity: 'info',
          title: `${sourceIslands} source page${sourceIslands === 1 ? '' : 's'} is islanded.`,
          detail: 'Source material is informational evidence; source islands do not require linking or remediation.',
          fix: { command_argv: null },
          collector: 'usage-shape',
          ask_user: false,
        });
      }
      if (health.embed_coverage < 0.7 && health.missing_embeddings > 0) {
        findings.push({
          id: 'low_embed_coverage',
          severity: 'warn',
          title: `Only ${Math.round(health.embed_coverage * 100)}% of content is embedded — semantic search is degraded.`,
          detail: `${health.missing_embeddings} pages are missing embeddings. Backfill to restore full recall.`,
          fix: { command_argv: ['gbrain', 'embed', '--all'] },
          collector: 'usage-shape',
          ask_user: true,
        });
      }
      if ((health as any).knowledge_island_pages ?? health.orphan_pages) {
        const count = (health as any).knowledge_island_pages ?? health.orphan_pages;
        findings.push({
          id: 'orphan_pages',
          severity: 'info',
          title: `${count} page${count === 1 ? ' has' : 's have'} no links in or out.`,
          detail: 'Orphaned knowledge pages do not surface through graph traversal — connect or review them.',
          fix: { command_argv: ['gbrain', 'orphans'] },
          collector: 'usage-shape',
          ask_user: true,
        });
      }
      if (health.dead_links > 0) {
        findings.push({
          id: 'dead_links',
          severity: 'info',
          title: `${health.dead_links} link${health.dead_links === 1 ? '' : 's'} point to a page that no longer exists.`,
          fix: { command_argv: ['gbrain', 'doctor'] },
          collector: 'usage-shape',
          ask_user: true,
        });
      }
    } catch {
      /* getHealth unavailable → skip the health-derived findings */
    }

    return findings;
  },
};

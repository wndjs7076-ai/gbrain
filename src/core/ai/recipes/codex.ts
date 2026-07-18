import type { Recipe } from '../types.ts';

/** Local Codex OAuth shim exposing OpenAI-compatible chat completions. */
export const codex: Recipe = {
  id: 'codex',
  name: 'Codex (local)',
  tier: 'openai-compat',
  implementation: 'openai-compatible',
  // Historical evidence: commit 850d1ed3 configured the local shim here.
  base_url_default: 'http://127.0.0.1:11435/v1',
  // The local shim authenticates independently. Do not admit ambient credentials.
  auth_env: { required: [], optional: [] },
  touchpoints: {
    expansion: {
      models: ['gpt-5.6-sol'],
      cost_per_1m_tokens_usd: 0,
      price_last_verified: '2026-07-18',
    },
    chat: {
      models: ['gpt-5.6-sol'],
      supports_tools: true,
      supports_subagent_loop: true,
      supports_prompt_cache: false,
      max_context_tokens: 200000,
      cost_per_1m_input_usd: 0,
      cost_per_1m_output_usd: 0,
      price_last_verified: '2026-07-18',
    },
  },
  setup_hint: 'Run the local Codex shim and configure chat/expansion as codex:gpt-5.6-sol. Authentication is managed by Codex.',
};

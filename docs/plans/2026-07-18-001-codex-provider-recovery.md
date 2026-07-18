---
title: "fix: Restore the dedicated Codex provider"
type: fix
status: approved
date: 2026-07-18
---

# fix: Restore the dedicated Codex provider

## Decision

Restore `codex` as a dedicated static OpenAI-compatible provider with the exact `gpt-5.6-sol` model for chat and expansion. The provider uses the local `/v1/chat/completions` shim and the AI SDK sentinel `Authorization: Bearer unauthenticated`; it does not use an external API key, OpenRouter identity, Anthropic fallback, or the OpenAI Responses API.

## Evidence

A sanitized live request to the local shim used `POST /v1/chat/completions`, `Authorization: Bearer unauthenticated`, model `gpt-5.6-sol`, and prompt `Reply only READY`. It returned HTTP 200, response model `gpt-5.6-sol`, text `READY`, and finish reason `stop`. The shim's stale `/v1/models` catalog is a separate metadata issue and is not routing authority for this static provider.

## Contract

- Register one static `codex` recipe with chat and expansion restricted to `gpt-5.6-sol`.
- Pin `auth_env.required` and `auth_env.optional` to empty arrays so ambient provider credentials cannot replace the sentinel.
- Preserve the selected/request model in `ChatResult.model`; record provider response identity separately for provenance.
- Require strict subagent-loop capability consistently in queue admission, execution, and doctor checks.
- Keep JSON stdout parseable and emit only redacted actor/self-upgrade evidence on stderr.
- Preserve unrelated OpenRouter configuration and existing Codex tier overrides.

## Cutover

After focused tests and read-only actor gates pass, update exactly these explicit selectors atomically from `openrouter:gpt-5.5` to `codex:gpt-5.6-sol`: `models.default`, `models.tier.subagent`, `models.dream.synthesize`, `models.dream.synthesize_verdict`, `models.dream.patterns`, `facts.extraction_model`, `models.expansion`, and `models.chat`. Then perform one planned service restart and one source-explicit `extract_atoms` drain bounded to 120 seconds. A failed atomic precondition changes nothing.

## Consequences and follow-ups

The provider identity and local wire contract are explicit and actor-independent. Upgrades must retain the recipe and its wire, expansion, provenance, strict-admission, and actor tests. The local shim now defaults to and advertises `gpt-5.6-sol` while retaining older compatibility entries.

The single bounded `extract_atoms` drain reduced the source-scoped page backlog from 2272 to 2267, and the shim recorded successful `gpt-5.6-sol` chat-completions requests. The caller's 150-second outer envelope terminated while an in-flight batch was still running: the drain loop checks its 120-second deadline only between batches, while one shim request may run for up to 300 seconds. Atom writes from completed calls committed before termination, but the phase-level receipt is written only after the batch returns, so no new receipt was persisted. This leaves response-model receipt evidence inconclusive. The drain was not retried; hard per-batch deadline propagation remains follow-up work.

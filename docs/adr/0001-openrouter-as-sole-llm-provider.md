# 0001 — OpenRouter as the sole LLM provider

Status: Accepted. Amended by ADR 0022: a user may run their AI on their own
key, which from its phase 2 can be an Anthropic or OpenAI key used directly.
QuickMind's own key still goes only through OpenRouter.

## Context

QuickMind routes many model tiers (Gemini Flash / Flash-Lite / Pro, Claude
Sonnet/Haiku, GPT-class, Perplexity Sonar for web) across chat, commands, meeting
notes, memory extraction, and file generation. Integrating each provider's SDK
directly would multiply auth, billing, and failover surfaces.

## Decision

All LLM calls go through **OpenRouter** (`server/openrouterClient.js`,
`server/aiServices.js`), keyed by a single `OPENROUTER_API_KEY`. Model choice is a
key into `OPENROUTER.models` in `server/config.js`; auto-routing picks a tier per
query. Pricing/metering is keyed by the routed model ID.

## Consequences

- One key, one bill, uniform streaming + usage accounting; easy to swap a model by
  changing a config slug.
- Provider-specific features are only available if OpenRouter exposes them.
- Cost correctness depends on the `PRICING` table matching OpenRouter list prices
  (see the credit-audit history and ADR 0003).

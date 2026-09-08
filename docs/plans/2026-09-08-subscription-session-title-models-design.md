# Subscription Session Title Models

## Goal

Prevent session-title generation from using API-key billing.

## Design

Choose title models by provider and ID. Prefer
`openai-codex/gpt-5.3-codex-spark`, then the active model. Accept a candidate
only when Pi reports OAuth authentication. If none qualifies, retain the
existing warning.

## Test

Verify API-key candidates are rejected, OAuth candidates are preferred, and
an active OAuth model remains the fallback.

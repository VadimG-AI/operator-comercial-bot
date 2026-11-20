# Skin Look AI Seller v4

Current sanitized source snapshot of the AI seller used for Messenger and Instagram.

This repository is public. It intentionally contains no production credentials, database dumps, customer conversations, CRM exports, runtime logs, deployment backups, or generated dependencies.

## What to review first

1. [Diagnostic for Victor](docs/DIAGNOSTIC_FOR_VICTOR.md)
2. [GitHub Issue #1](https://github.com/VadimG-AI/operator-comercial-bot/issues/1)
3. Message pipeline:
   - `src/http/routes/metaWebhook.ts`
   - `src/http/routes/instagramWebhook.ts`
   - `src/db/eventRepository.ts`
   - `src/workers/processEventJob.ts`
   - `src/workers/shadowReviewJob.ts`
   - `src/channels/sendpulse/outboundService.ts`
   - `src/orders/aiOrderDraft.ts`
   - `src/workers/writeOrderJob.ts`

## Local verification

Requirements: Node.js 24 and PostgreSQL for integration tests.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Copy `.env.example` to `.env` only in a private local environment and fill it with your own credentials. Never commit `.env`. Live-server credential-management scripts are deliberately absent from this public snapshot.

## Repository history

The former minimal `server.js` prototype is preserved at `legacy/server.js`. The TypeScript application under `src/` is the current review target.

See [Publication scope](docs/PUBLICATION_SCOPE.md) for the excluded production-only material.

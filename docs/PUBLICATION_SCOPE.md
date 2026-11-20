# Publication scope

Included:

- application source under `src/`;
- database migrations;
- infrastructure definitions without secret contents;
- scripts;
- automated tests;
- approved catalog and synthetic provider fixtures;
- public-safe runbooks, specifications and implementation plans;
- package manifests and `.env.example` placeholders.

Excluded from this public repository:

- `.env` and every credential/token/key;
- production database dumps and backups;
- deployment archives and generated `dist/` output;
- `node_modules/`;
- runtime logs and operational checkpoint history;
- real/anonymized customer conversation replay datasets;
- CRM exports, order exports and Shopify payloads containing contact fields;
- local output reports that may quote production identifiers.
- administrative scripts containing the real VPS address or commands that read/write live secrets and passwords.

The exclusions do not change the application source. They prevent publication of production data while keeping the code path reviewable.

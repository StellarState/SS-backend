# Local development and worker coordination (#1046, #1047, #1055, #1056)

## One-command setup

Run `bash scripts/setup-local.sh`. It starts PostgreSQL 16 and Redis 7 via
`docker-compose.yml`, installs dependencies, runs migrations and loads the
deterministic seed. Credentials and ports match `.env.example`. The seed
refuses to run when `NODE_ENV=production`.

## PostgreSQL test database

Tests that need a database must use the shared PostgreSQL helper rather than
in-memory SQLite, so enums, JSON operators and migrations match production.
Create an isolated schema per test file and run migrations once per run. Pure
unit tests must remain database-free.

## Linting

`npm run lint` now uses `eslint.config.mjs` (ESLint 9 + typescript-eslint 8).
Floating promises and unsafe `any` in services are reported. The legacy
`.eslintrc.cjs` has been removed.

## Multi-instance workers

`withJobLock(job, instanceId, run)` takes a PostgreSQL advisory lock before a
scheduled run and releases it in `finally`. Two API instances never run the
same job concurrently, and a crashed owner does not block future runs.
Set `WORKERS_ENABLED=false` to disable workers on a given instance.

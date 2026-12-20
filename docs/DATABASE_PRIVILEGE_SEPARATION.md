# Database privilege separation (issue #1006)

The running API and the migration tooling now use **separate PostgreSQL
roles with separate credentials**, so a compromised or misbehaving API
process cannot alter the schema, and the migration role is never used to
serve traffic.

| Identity | Env var | Used by | Needs |
| --- | --- | --- | --- |
| Runtime role | `DATABASE_URL` | the running API (`src/config/database.ts`'s `dataSource`) | `SELECT`/`INSERT`/`UPDATE`/`DELETE` on application tables, `USAGE` on sequences |
| Migration role | `MIGRATION_DATABASE_URL` | `npm run db:migrate` / `migration:revert` / `migration:show` (`src/config/data-source.ts`'s `cliDataSource`), which TypeORM connects to via `-d src/config/data-source.ts` | `CREATE`/`ALTER`/`DROP` on schema objects, plus everything the runtime role has |

If `MIGRATION_DATABASE_URL` is unset, migration commands fall back to
`DATABASE_URL` and a warning is logged — this keeps local development
working with one database user, but means that role is not actually
least-privilege until you set `MIGRATION_DATABASE_URL` separately.

## Required grants

Run once per database, as a superuser or the database owner:

```sql
-- Runtime role: reads and writes rows, never changes schema.
CREATE ROLE stellarsettle_runtime WITH LOGIN PASSWORD '...';
GRANT CONNECT ON DATABASE stellarsettle TO stellarsettle_runtime;
GRANT USAGE ON SCHEMA public TO stellarsettle_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO stellarsettle_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stellarsettle_runtime;

-- So tables created by FUTURE migrations are automatically readable/writable
-- by the runtime role without a manual grant after every migration:
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stellarsettle_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO stellarsettle_runtime;

-- Migration role: owns the schema, so it can create/alter/drop.
CREATE ROLE stellarsettle_migrator WITH LOGIN PASSWORD '...';
GRANT CONNECT ON DATABASE stellarsettle TO stellarsettle_migrator;
GRANT ALL PRIVILEGES ON SCHEMA public TO stellarsettle_migrator;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO stellarsettle_migrator;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO stellarsettle_migrator;
```

Simplest, most robust setup: make `stellarsettle_migrator` the **owner**
of the database (or at least of the `public` schema) rather than granting
object-by-object — new tables it creates are then automatically owned by
it, and the `ALTER DEFAULT PRIVILEGES` statements above cover the runtime
role's access to them.

## Deployment / CI order

1. Set `DATABASE_URL` to the runtime role's connection string, and
   `MIGRATION_DATABASE_URL` to the migration role's connection string, as
   separate secrets.
2. Before starting the API, run migrations as their own step:
   `npm run db:migrate` (already the documented local-dev order in
   [DB_WORKFLOW.md](./DB_WORKFLOW.md)).
3. Start the API (`npm start` / `npm run start:prod`). It no longer applies
   migrations itself — `ensureDatabaseReady` (src/config/migration-startup.ts)
   now **fails fast** if it detects pending migrations, instead of trying
   to run them with the runtime role's (intentionally limited) privileges.
4. Rotating either role's credentials only requires updating that role's
   env var and restarting the corresponding process — the two are
   independent.

## Verifying it's working

- Starting the API with pending migrations and only `DATABASE_URL` set to
  the least-privilege runtime role now throws:
  `Pending migrations detected: ... This process does not apply migrations
  itself — run \`npm run db:migrate\` ...` — a clear, actionable error
  instead of a driver-level failure deep inside a transaction.
- Running `npm run db:migrate` with `MIGRATION_DATABASE_URL` pointed at the
  **runtime** role by mistake (i.e. a role without `CREATE`/`ALTER`) fails
  with: `Migration run failed: insufficient privilege (42501). ... use the
  migration role (MIGRATION_DATABASE_URL), not the runtime API role.` —
  confirming the wrong-role case is reported actionably, per this issue's
  acceptance criteria, rather than surfacing as a bare Postgres error.

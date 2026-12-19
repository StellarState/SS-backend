#!/usr/bin/env bash
# Deterministic, idempotent local seed (#1046). Refuses to run in production.
set -euo pipefail

if [ "${NODE_ENV:-development}" = "production" ]; then
  echo "Refusing to seed a production database" >&2
  exit 1
fi

echo "Run migrations first: npm run db:migrate"
echo "Then load scripts/seed.ts with: npx ts-node -r tsconfig-paths/register scripts/seed.ts"

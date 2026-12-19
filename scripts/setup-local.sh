#!/usr/bin/env bash
# One-command local setup: dependencies + migrated database + seed (#1046).
set -euo pipefail
docker compose up -d
npm install
npm run db:migrate
bash scripts/seed.sh

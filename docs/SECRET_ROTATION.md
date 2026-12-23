# Environment secret rotation monitoring

The service rejects known placeholder values during configuration loading,
before database initialization. The error identifies environment-variable
names only; it never includes credential values.

Configured secrets are reported at startup and checked periodically. The
default rotation age is 90 days and the default check interval is 24 hours.
`SECRET_ROTATION_MAX_AGE_DAYS` and `SECRET_ROTATION_CHECK_INTERVAL_MS` can
override those thresholds with positive integers.

Provide a rotation timestamp alongside each secret to report its age:

```dotenv
JWT_SECRET_ROTATED_AT=2026-01-15T12:00:00Z
IPFS_JWT_ROTATED_AT=2026-01-15T12:00:00Z
```

The timestamp variable is the secret's name suffixed with `_ROTATED_AT`. It must
be a valid ISO-8601 timestamp that is not in the future. Configured secrets
without a timestamp are reported as `unknown`; secrets at or beyond the
configured maximum age are reported as `stale`.

Rotation status logs and Prometheus metrics expose only the secret variable
name, its source class (`environment`), its category, age in days, and status.
Secret values and exact rotation timestamps are never included. Prometheus
exports `stellarsettle_secret_rotation_age_days`,
`stellarsettle_secret_rotation_stale`, and
`stellarsettle_secret_rotation_unknown`.

The monitored variables are `JWT_SECRET`, `JWT_PREVIOUS_SECRET`,
`ADMIN_JWT_SECRET`, `ADMIN_API_KEY`, `IPFS_JWT`, `SENDGRID_API_KEY`,
`KYC_WEBHOOK_SECRET`, `WEBHOOK_SECRET`, `PLATFORM_SECRET_KEY`,
`STELLAR_PLATFORM_SECRET_KEY`, `DATABASE_URL`, and `REDIS_URL`. Only variables
present in the environment are reported.

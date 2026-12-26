# Audit log search and export

Operators need to answer "who changed what, and when" from the
`user_audit_logs` table without gaining broad access to wallet or document
identifiers. `GET /admin/audit-logs` serves that need with a redacted, normalized
view; `GET /admin/audit-logs/export` serves bulk needs under a second,
independent credential.

## Endpoints

### `GET /admin/audit-logs`

Requires the ordinary admin credential (admin JWT role, or `x-admin-key`
matching `ADMIN_API_KEY`), exactly like every other admin route.

Only these query parameters affect the query; anything else is ignored:

| Parameter | Semantics                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `action`  | Equality filter on the audit action. Must be one of the recorded actions (see below); anything else returns `400 INVALID_FILTER`. |
| `from`    | Inclusive ISO 8601 lower bound on `createdAt`. Malformed values return `400 INVALID_DATE`.                                        |
| `to`      | Inclusive ISO 8601 upper bound on `createdAt`.                                                                                    |
| `cursor`  | Opaque keyset cursor from a previous response's `meta.nextCursor`. Malformed values return `400 INVALID_CURSOR`.                  |
| `limit`   | Page size, an integer between 1 and 100; default 20. Out-of-range values return `400 INVALID_LIMIT`.                              |

Ordering is stable: `createdAt DESC, id DESC`, so identical inputs return
identical pages regardless of concurrent writes, and the cursor is a keyset
cursor (never an offset), so paging stays correct while new rows arrive.

Every response carries `meta.fieldAllowlist`, the exhaustive list of fields a
search record may contain:

```
id, targetUserId, actorUserId, action, previousValue, newValue, reason, createdAt
```

### `GET /admin/audit-logs/export`

Requires the admin credential **and** an `x-export-token` header whose value
equals `AUDIT_EXPORT_SECRET`. The token is compared in constant time, so the
secret cannot be recovered by timing responses. A missing or wrong token
returns `403 EXPORT_FORBIDDEN` and the secret is never included in any
response or log line. Leaving `AUDIT_EXPORT_SECRET` unset disables export
entirely, while search keeps working.

The export accepts the same `action`, `from` and `to` filters as search. It
returns at most 1 000 rows, oldest first, and documents the same fields in
`meta.fieldAllowlist` (the `EXPORT_FIELD_ALLOWLIST`), so consumers know exactly
which keys may appear.

## Privacy rules

- **Redacted UUIDs in search.** `id`, `targetUserId` and `actorUserId` are
  redacted to their first 8 hex characters followed by asterisks, enough to
  correlate rows in a support conversation without reconstructing the
  identifier. Full UUIDs exist only in the export, behind the separate token.
- **Truncated free text.** `reason` is capped at 120 characters plus an
  ellipsis, so a pasted secret or long free-text note cannot be read out of a
  search response. The export returns the untruncated value because its
  consumers are already trusted with full identifiers.
- **No raw IPs.** The audit table stores no IP column and no IP is added to
  records at write time, so no search or export field can contain one. The
  allowlists are asserted by tests not to contain `ip`, `wallet`, `documentId`,
  `token`, `secret` or `password`.
- **Allowlisted filters.** Only `action`, `from` and `to` reach the database.
  Any other query parameter is dropped before the query is built, so a caller
  cannot widen the result set (for example by filtering on a target user id)
  through an unexpected parameter.

## Authorized action values

`action` accepts exactly the actions the audit trail records, defined once in
`AUDIT_ACTIONS` in `src/services/audit-log-search.service.ts`:

`role_updated`, `suspended`, `unsuspended`, `appeal_submitted`,
`appeal_under_review`, `appeal_approved`, `appeal_rejected`,
`payout_address_requested`, `payout_address_approval`,
`payout_address_approved`, `payout_address_revoked`, `payout_address_expired`.

Adding an action to `UserAuditAction` therefore requires adding it to
`AUDIT_ACTIONS` as well; the unit tests fail until both lists agree.

Retention of these same records — batched purges and legal holds — is
documented separately in [audit log retention](./AUDIT_LOG_RETENTION.md).

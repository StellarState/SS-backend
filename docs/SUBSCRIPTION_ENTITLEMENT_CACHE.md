# Subscription entitlement cache

Issue #895. `GET /api/v1/subscriptions/status` answers from a short-lived cache
of on-chain key holdings. This document describes how that cache follows
holding changes.

## Flow for a `holding_changed` event

1. **Project.** `SubscriptionHoldingProjection` writes the new balance (and
   minimum, if the event carries one) to `key_subscriptions` in one
   transaction. The write applies only if the event is newer, by
   `(ledger, event id)`, than the one recorded in `holding_ledger` /
   `holding_event_id`. Out-of-order deliveries and concurrent commits
   therefore converge on the newest holding. A superseded event writes nothing
   and evicts nothing.
2. **Invalidate, after commit.** Only once the transaction has committed are
   the affected cached statuses evicted:

   | Event names           | Evicted                                  |
   | --------------------- | ---------------------------------------- |
   | wallet and key        | that wallet's status for that key        |
   | key only              | every cached wallet of that key          |
   | neither, or positional data | every cached status                |

   An event for a wallet without a `key_subscriptions` row is still a valid
   holding change (for example, a first purchase), so its cache entry is still
   evicted.

## Failure handling

- **The projection fails** (database error, malformed balance): the
  transaction rolls back, the cache is not touched, and the error goes to the
  event bus. Access that was valid stays valid; nothing is revoked on the
  strength of a write that did not happen.
- **The eviction fails** (for example, Redis is unreachable): the database is
  already correct, the failure is logged and counted, and the cache TTL still
  bounds how long the old answer can be served.

## Stale-read guards

- **In-flight reads.** A chain read that started before an invalidation
  could finish after it and write the pre-change answer back into the cache.
  Each in-flight read is registered, an invalidation marks matching reads as
  stale, and a stale read answers its caller but is not cached.
- **Age bound.** A cached answer older than `SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS`
  is never served, even if a shared (Redis) entry was written with a longer
  TTL by a differently configured replica.

## The bound

On the replica that indexes the event, a change is visible on the next read.
On other replicas, which do not receive the event and only share the cache
through Redis when it is configured, the bound is
`SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS` (default 30, at most 300). The same
bound applies when an eviction fails.

## Metrics

All counters are prefixed `stellarsettle_`.

| Counter                                                  | Meaning                                       |
| -------------------------------------------------------- | --------------------------------------------- |
| `subscription_status_cache_hits_total`                   | Answers served from the cache.                |
| `subscription_status_cache_misses_total`                 | Answers read from the chain.                  |
| `subscription_status_cache_invalidations_total`          | Invalidations applied.                        |
| `subscription_status_cache_invalidated_keys_total`       | Cached statuses evicted.                      |
| `subscription_status_cache_stale_writes_skipped_total`   | In-flight reads not cached after a change.    |
| `subscription_status_cache_stale_reads_rejected_total`   | Cached answers rejected as older than the bound. |
| `subscription_holding_projections_applied_total`         | Holding events projected.                     |
| `subscription_holding_projections_superseded_total`      | Holding events older than the stored one.     |
| `subscription_holding_projections_failed_total`          | Projections that failed and evicted nothing.  |
| `subscription_entitlement_invalidation_failures_total`   | Evictions that failed after a commit.         |

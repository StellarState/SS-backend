# Database transaction duration and lock-wait metrics

Exposed on the existing `/metrics` endpoint in Prometheus text format. The only label is `operation`, a fixed name chosen at the call site (e.g. `settlement_prepare_intent`). Investor, invoice and investment identifiers are never used as labels, values, or in the structured logs these emit.

## Metrics

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `stellarsettle_db_transaction_duration_seconds` | histogram | `operation` | Wall-clock time spent inside an instrumented transaction's callback (its actual execution, once started). |
| `stellarsettle_db_transaction_queue_wait_seconds` | histogram | `operation` | Time between requesting the transaction and its callback starting to run — a proxy for pool exhaustion or lock contention blocking the transaction from even beginning. |

Histogram buckets (seconds): 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30.

Every instrumented transaction also logs a structured `"Database transaction completed"` entry (info on success, warn on failure) with `operation`, `queue_wait_ms`, `execution_ms`, and `outcome`.

## Instrumented operations

- `settlement_prepare_intent` — the settlement flow's pessimistic-write transaction (locks the invoice, its confirmed investments, and any existing settlement intent).
- `settlement_claim_intent` — the small claim step that flips a prepared intent to submitting; also wrapped in `withTransientRetry` (see below), so a transient failure here is retried once before it shows up as a `failed` outcome.

## Correlating a slow operation with PostgreSQL diagnostics

`queue_wait_seconds` tells you *that* a transaction was blocked starting, not *why*. To find the cause for a specific slow window:

1. Note the operation name and the approximate timestamp from the structured log line (it includes `queue_wait_ms`/`execution_ms` for the exact transaction, not just the aggregate histogram).
2. On the database, during that window, query `pg_stat_activity` for rows with `wait_event_type = 'Lock'` to see which backends were waiting and on what.
3. Cross-reference with `pg_locks` (join on `pid`) to see which relation/row the lock was held on, and `pg_stat_activity` again for the *holder's* query text and `query_start`, to find the long-running transaction that was blocking it.

## Suggested alert thresholds

| Alert | Condition | Severity |
| --- | --- | --- |
| Settlement lock contention rising | `histogram_quantile(0.95, rate(stellarsettle_db_transaction_queue_wait_seconds_bucket{operation="settlement_prepare_intent"}[15m])) > 1` | warning |
| Settlement transaction duration rising | `histogram_quantile(0.95, rate(stellarsettle_db_transaction_duration_seconds_bucket{operation="settlement_prepare_intent"}[15m])) > 5` | warning |

Thresholds are starting points. Tune them against observed settlement volume.

## Bounded retry for transient failures

`src/utils/db-transient-retry.ts`'s `withTransientRetry` retries a call, with bounded exponential backoff, only on Postgres `serialization_failure` (`40001`) or `deadlock_detected` (`40P01`) — both roll the transaction back with no visible effect, so retrying cannot duplicate a side effect. Every other error, including any other database error, fails immediately. Each retry increments the `stellarsettle_db_transient_retry_<operation>_total` counter and logs a warn with the SQL state and attempt number. Only wrap call sites that are entirely self-contained database writes — any external call (Stellar submission, a payment provider, a webhook) must happen outside the retried function.

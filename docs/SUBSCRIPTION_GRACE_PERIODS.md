# Subscription grace periods

Issue #896. A renewal payment, or the indexer that records it, can arrive late.
Instead of cutting access off the moment a subscription lapses, each
subscription type gets a bounded grace period.

## States

| State     | Access | Meaning                                                        |
| --------- | ------ | -------------------------------------------------------------- |
| `active`  | yes    | The paid period has not ended.                                 |
| `grace`   | yes    | The paid period ended less than the type's grace period ago.  |
| `expired` | no     | Grace ran out. Terminal until the subscription is renewed.     |

The on-chain status endpoint (`GET /api/v1/subscriptions/status`) reports the
same states, plus `insufficient_holding` when the wallet holds less than the
key's minimum. A balance shortfall is not a payment delay, so it gets no grace.

Both the database lifecycle and the status endpoint use one rule,
`evaluateSubscriptionState` in `src/lib/subscription-grace-policy.ts`:

```
now <  expiry                  -> active
expiry <= now < expiry + grace -> grace
now >= expiry + grace          -> expired
```

## Configuration

| Variable                                  | Default | Notes                                          |
| ----------------------------------------- | ------- | ---------------------------------------------- |
| `SUBSCRIPTION_GRACE_PERIOD_HOURS`         | `0`     | Grace for types without their own setting.     |
| `SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE` | none    | JSON, e.g. `{"vip":72,"trial":0}`.             |
| `SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS`     | `0`     | Lower bound for every grace period.            |
| `SUBSCRIPTION_GRACE_PERIOD_MAX_HOURS`     | `168`   | Upper bound; may not exceed 720 (30 days).     |
| `SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS`    | `60000` | How often lapsed subscriptions are processed.  |

Any value outside its bounds, or malformed, stops startup. Values are never
clamped, so a typo cannot silently grant or remove access. With the defaults
there is no grace, which matches the behaviour before #896.

`GET /api/v1/subscriptions/grace-policy` publishes the active policy.

A subscription's type is the `subscription_type` column of
`key_subscriptions` (default `default`).

## How transitions are applied

A sweep runs at startup and then every `SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS`.
Every transition is one conditional `UPDATE` that names the state it leaves:

- **Grace is anchored to the expiry date.** `grace_ends_at` is set to
  `expiry_date + grace` when grace starts and never moves afterwards. A restart
  or an outage does not extend grace, and if the whole grace period passed
  while the scheduler was down the subscription goes straight to `expired`
  (logged with `lateByMs`).
- **Access is lost atomically.** `status` and `is_active` change in the same
  statement, and a database CHECK constraint keeps them in agreement.
- **Policy changes are not retroactive.** A new grace period applies to
  subscriptions that lapse afterwards; one already in grace keeps its deadline.
- **Replicas are safe.** A transition another replica already made affects no
  rows and is counted as `skippedConcurrent`.

## Renewal

`SubscriptionLifecycleService.renew` and the `subscription_renewed` contract
event (`wallet`, `key_id`, `expires_at` as unix seconds or ISO-8601) move a
subscription back to `active`:

- In grace, the pending expiration is cancelled. If the sweep had already
  read the row as due, its conditional `UPDATE` no longer matches, so the
  renewal wins.
- From `expired`, access is restored.
- A renewal only moves the expiry forward. A delayed or replayed renewal that
  would shorten the subscription is ignored and logged as stale.

## Logs

| Message                                | When                                   |
| -------------------------------------- | -------------------------------------- |
| `subscription.grace.started`           | A lapsed subscription enters grace.    |
| `subscription.grace.expired`           | Grace ran out and access was removed.  |
| `subscription.renewed`                 | Renewal applied (`cancelledGrace`, `reactivated`). |
| `subscription.renewal.stale`           | Renewal ignored as older than current. |
| `subscription.renewal.unknown_subscription` | No matching subscription.         |

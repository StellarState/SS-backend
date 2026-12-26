# Authentication requirement matrix

Generated from `src/tools/route-auth-matrix.ts`, which statically reads
every `router.<verb>(path, ...)` call under `src/routes/**` and classifies
it by the actual middleware applied — directly, via a local alias, via a
whole-router `router.use(gate)` gate, or inherited through a sub-router
mount — not by a hand-maintained list. `tests/route-auth-matrix.test.ts`
fails CI if a route's live classification no longer matches the committed
baseline in `docs/route-auth-matrix.json`, so this file can't silently
drift from what the code does.

Classifications: **anonymous** (no credential required), **authenticated**
(any valid wallet/session token), **admin** (admin role or admin API key).

Known limitation: the extractor tracks blanket `router.use(gate)` gates
and sub-router mounts per file/one level deep, which matches every
pattern currently in this repo, but does not execute the app — a gate
applied in a way this static reader can't see would not be caught.

## `src/routes/accreditation.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:wallet` | authenticated |
| PATCH | `/:wallet` | authenticated |
| GET | `/:wallet/eligibility/:invoiceId` | authenticated |

## `src/routes/admin/admin.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/acl` | admin |
| GET | `/acl/log` | admin |
| POST | `/approve-kyc` | admin |
| GET | `/invoices` | admin |
| POST | `/invoices/:id/approve` | admin |
| POST | `/invoices/:id/reject` | admin |
| PATCH | `/invoices/:invoiceId` | admin |
| POST | `/invoices/:invoiceId/extensions/:requestId/review` | admin |
| PATCH | `/kyc/:id/review` | admin |
| GET | `/metrics` | admin |
| GET | `/notification-dead-letters` | admin |
| DELETE | `/notification-dead-letters/:eventId` | admin |
| POST | `/notification-dead-letters/:eventId/replay` | admin |
| GET | `/onboarding-bonus/pool-balance` | admin |
| POST | `/reject-kyc` | admin |
| POST | `/revoke-kyc` | admin |

## `src/routes/admin/analytics-trends.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/trends` | admin |

## `src/routes/admin/audit-logs.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | admin |
| GET | `/export` | admin |

## `src/routes/admin/fees.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/fees` | admin |
| PUT | `/fees` | admin |
| GET | `/fees/history` | admin |

## `src/routes/admin/fraud-reports.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | admin |
| GET | `/:reportId/history` | admin |

## `src/routes/admin/governance.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/dividend-cycles/:contractId/:cycleId/freeze` | admin |
| POST | `/dividend-cycles/:contractId/:cycleId/freeze` | admin |
| POST | `/dividend-cycles/:contractId/:cycleId/thaw` | admin |
| POST | `/payout-addresses/:id/approve` | admin |
| POST | `/payout-addresses/:id/revoke` | admin |
| GET | `/payout-addresses/:wallet` | admin |
| GET | `/payout-addresses/users/:userId/history` | admin |
| GET | `/suspension-appeals` | admin |
| POST | `/suspension-appeals/:id/decision` | admin |
| POST | `/suspension-appeals/:id/review` | admin |
| GET | `/suspension-appeals/users/:userId` | admin |

## `src/routes/admin/indexer-control.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | admin |
| POST | `/pause` | admin |
| POST | `/resume` | admin |

## `src/routes/admin/investment-eligibility.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/investments/:investmentId/eligibility-evidence` | admin |

## `src/routes/admin/maintenance.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| DELETE | `/` | admin |
| GET | `/` | admin |
| PUT | `/` | admin |

## `src/routes/admin/pool-rebalances.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/:poolId/rebalances/:rebalanceId/execute` | admin |
| GET | `/:poolId/rebalances/dry-run` | admin |
| GET | `/:poolId/rebalances/intents` | admin |
| GET | `/:poolId/rebalances/intents/:intentId` | admin |

## `src/routes/admin/revenue-anomalies.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | admin |

## `src/routes/admin/royalties.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/analytics` | admin |

## `src/routes/admin/settlement.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/invoices/:invoiceId/settle` | admin |

## `src/routes/admin/users.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | admin |
| GET | `/:id` | admin |
| PATCH | `/:id/role` | admin |
| PATCH | `/:id/suspend` | admin |
| PATCH | `/:id/unsuspend` | admin |

## `src/routes/admin/waitlist.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | admin |
| POST | `/:wallet/approve` | admin |
| POST | `/bulk-approve` | admin |

## `src/routes/admin/worker-health.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | admin |
| GET | `/horizon-cursors` | admin |
| POST | `/horizon-cursors/:streamKey/release` | admin |

## `src/routes/auth.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/challenge` | anonymous |
| POST | `/challenge` | anonymous |
| GET | `/me` | authenticated |
| GET | `/sessions` | authenticated |
| DELETE | `/sessions/:id` | authenticated |
| POST | `/verify` | anonymous |

## `src/routes/auto-invest.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/rules` | authenticated |
| POST | `/rules` | authenticated |
| DELETE | `/rules/:ruleId` | authenticated |

## `src/routes/benchmark.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:invoiceId/benchmark` | anonymous |
| GET | `/:sector` | anonymous |
| GET | `/:sector/snapshots` | anonymous |
| GET | `/:sector/snapshots/:snapshotId` | anonymous |
| GET | `/methodologies` | anonymous |

## `src/routes/community-programs.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/invoices/:id/reports` | authenticated |
| POST | `/referrals/claim` | authenticated |
| GET | `/referrals/history` | authenticated |
| POST | `/referrals/register` | authenticated |
| GET | `/referrals/stats` | authenticated |
| GET | `/reports` | authenticated |
| PATCH | `/reports/:id` | authenticated |
| POST | `/waitlist` | anonymous |
| GET | `/waitlist/:wallet` | anonymous |
| POST | `/waitlist/:wallet/approve` | authenticated |
| POST | `/waitlist/referral` | anonymous |

## `src/routes/dividends.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/claimable` | authenticated |
| GET | `/claims` | authenticated |
| POST | `/claims` | authenticated |
| POST | `/claims/:key/transaction` | authenticated |
| GET | `/cycle-config` | authenticated |
| PATCH | `/cycle-config` | authenticated |
| POST | `/cycles/:snapshotId/lock` | authenticated |
| POST | `/cycles/:snapshotId/reconcile` | authenticated |
| POST | `/distribute` | authenticated |
| GET | `/history` | authenticated |
| GET | `/summary` | authenticated |

## `src/routes/document-export.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/:id/documents/export` | authenticated |
| DELETE | `/:id/documents/export/:jobId` | authenticated |
| GET | `/:id/documents/export/:jobId` | authenticated |
| GET | `/:id/documents/export/:jobId/download` | anonymous |

## `src/routes/downloads.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| DELETE | `/:jobId` | authenticated |
| GET | `/redeem` | authenticated |

## `src/routes/fx.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/rates` | anonymous |
| GET | `/rates/:pair` | anonymous |

## `src/routes/governance.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | authenticated |
| POST | `/` | authenticated |
| POST | `/` | authenticated |
| GET | `/mine` | authenticated |

## `src/routes/indexer-views.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/invoices/:invoice_id/rating` | anonymous |
| GET | `/issuers/:wallet/rating` | anonymous |
| GET | `/orders/:wallet/cancelled` | anonymous |
| GET | `/pools/:pool_id/rebalances/history` | anonymous |
| GET | `/pools/:pool_id/rebalances/pending` | anonymous |

## `src/routes/investment.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/` | authenticated |
| GET | `/analytics` | authenticated |
| GET | `/dashboard` | authenticated |

## `src/routes/investor-insights.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:invoice_id/yield-adjustment` | anonymous |
| GET | `/:invoice_id/yield-adjustment/history` | anonymous |
| GET | `/:wallet/alert-preferences` | authenticated |
| PUT | `/:wallet/alert-preferences` | authenticated |
| POST | `/:wallet/alert-preferences/preview` | authenticated |
| GET | `/:wallet/onboarding-bonus` | authenticated |

## `src/routes/investor.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| PUT | `/:wallet/accreditation` | authenticated |
| GET | `/:wallet/score` | anonymous |
| GET | `/:wallet/score/history` | anonymous |
| GET | `/:wallet/settlements` | authenticated |
| GET | `/:wallet/settlements/export` | authenticated |
| POST | `/acknowledge` | authenticated |
| GET | `/acknowledgement-status` | authenticated |
| POST | `/export` | authenticated |
| GET | `/payouts/export/csv` | authenticated |
| GET | `/payouts/history` | authenticated |
| DELETE | `/risk-profile` | authenticated |
| GET | `/risk-profile` | authenticated |
| POST | `/risk-profile` | authenticated |

## `src/routes/invoice-documents.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:id/documents` | authenticated |
| POST | `/:id/documents` | authenticated |

## `src/routes/invoice-uploads.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/:id/uploads` | authenticated |
| GET | `/:id/uploads/:sessionId` | authenticated |
| PATCH | `/:id/uploads/:sessionId` | authenticated |
| POST | `/:id/uploads/:sessionId/complete` | authenticated |
| POST | `/:id/uploads/:sessionId/restart` | authenticated |

## `src/routes/invoice.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | anonymous |
| POST | `/` | anonymous |
| DELETE | `/:id` | anonymous |
| GET | `/:id` | anonymous |
| PUT | `/:id` | anonymous |
| GET | `/:id/announcements` | anonymous |
| GET | `/:id/document` | anonymous |
| POST | `/:id/document` | anonymous |
| GET | `/:id/escrow` | anonymous |
| POST | `/:id/extension-request` | authenticated |
| GET | `/:id/history` | anonymous |
| POST | `/:id/invest` | authenticated |
| GET | `/:id/orderbook` | anonymous |
| POST | `/:id/publish` | anonymous |
| POST | `/:id/submit` | anonymous |
| GET | `/:id/tokens` | anonymous |
| POST | `/:invoiceId/invest` | authenticated |
| GET | `/announcements/:announcementId/content` | anonymous |
| POST | `/batch-publish` | anonymous |
| POST | `/calculate-terms` | anonymous |
| GET | `/search` | anonymous |
| POST | `/submit` | anonymous |

## `src/routes/invoices/drafts.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/drafts` | authenticated |
| PUT | `/drafts` | authenticated |
| DELETE | `/drafts/:id` | authenticated |
| GET | `/drafts/:id` | authenticated |
| PUT | `/drafts/:id` | authenticated |

## `src/routes/invoices/refund.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/:invoiceId/refund` | authenticated |
| GET | `/refundable` | authenticated |

## `src/routes/issuer-analytics.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:wallet/analytics` | anonymous |

## `src/routes/issuer-profile.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/issuers/:wallet` | anonymous |

## `src/routes/issuer-reputation.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/issuers/:wallet/reputation` | anonymous |
| POST | `/issuers/:wallet/reputation/recompute` | authenticated |

## `src/routes/keys.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:id` | anonymous |
| GET | `/:id/buy-limit` | anonymous |
| GET | `/:id/curve-migrations` | anonymous |
| GET | `/:id/merge-proposals` | anonymous |
| GET | `/:id/merge-proposals/:proposalId` | anonymous |
| GET | `/ratings-leaderboard` | anonymous |

## `src/routes/kyc.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | authenticated |
| POST | `/` | authenticated |
| PATCH | `/:id/review` | admin |
| GET | `/history` | authenticated |
| POST | `/resubmit` | authenticated |
| PATCH | `/review/:id` | admin |
| GET | `/status` | authenticated |
| POST | `/submit` | authenticated |
| POST | `/webhook` | anonymous |

## `src/routes/marketplace.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | anonymous |
| GET | `/invoices` | anonymous |

## `src/routes/notification.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | authenticated |
| PATCH | `/:id/read` | authenticated |
| PATCH | `/read-all` | authenticated |
| POST | `/read-all` | authenticated |
| GET | `/unread-count` | authenticated |

## `src/routes/onboarding.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/complete` | authenticated |
| GET | `/status` | authenticated |

## `src/routes/onchain-event-views.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/investors/:wallet/loyalty` | anonymous |
| GET | `/invoices/:invoiceId/risk-status` | anonymous |
| GET | `/invoices/:invoiceId/syndicate` | anonymous |
| GET | `/pools/:poolId` | anonymous |

## `src/routes/portfolio.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | authenticated |

## `src/routes/referral-tier.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:wallet/tier` | anonymous |
| GET | `/:wallet/tier/history` | anonymous |

## `src/routes/royalties.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/claims` | authenticated |
| POST | `/claims/:key/transaction` | authenticated |
| GET | `/earnings` | authenticated |
| GET | `/history` | authenticated |
| GET | `/statements` | authenticated |
| GET | `/statements/export` | authenticated |

## `src/routes/secondary-auction.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:auctionId` | anonymous |
| GET | `/:auctionId/bids` | anonymous |
| POST | `/:auctionId/close` | anonymous |
| GET | `/:auctionId/ownership` | anonymous |
| GET | `/:invoiceId/auctions` | anonymous |

## `src/routes/secondary-depth.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/invoices/:invoiceId/depth` | anonymous |
| GET | `/invoices/:invoiceId/depth/history` | anonymous |

## `src/routes/secondary-market.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/listings` | anonymous |
| POST | `/listings` | authenticated |
| DELETE | `/listings/:id` | authenticated |
| GET | `/listings/:id` | anonymous |
| PATCH | `/listings/:id` | authenticated |
| POST | `/listings/:id/buy` | authenticated |
| POST | `/listings/:id/cancel` | authenticated |
| POST | `/listings/:id/purchase` | authenticated |

## `src/routes/secondary-market/price-history.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/invoices/:invoiceId/price-history` | authenticated |

## `src/routes/seller.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | authenticated |
| GET | `/dashboard` | authenticated |

## `src/routes/settlement.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| POST | `/:invoiceId` | anonymous |
| POST | `/admin/trigger/:invoiceId` | anonymous |

## `src/routes/subscriptions.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/grace-policy` | anonymous |
| GET | `/status` | anonymous |

## `src/routes/swap.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:id` | anonymous |
| GET | `/history` | authenticated |

## `src/routes/watchlist.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/` | authenticated |
| DELETE | `/:invoiceId` | authenticated |
| POST | `/:invoiceId` | authenticated |

## `src/routes/yield-boost.routes.ts`

| Method | Path | Classification |
| --- | --- | --- |
| GET | `/:invoiceId/boost/:wallet` | anonymous |

import { rpc as PayoutRpc } from "@stellar/stellar-sdk";
import { reconcilePayoutOutcomes } from "./workers/payout-outcomes.worker";
import { PayoutClaimsService } from "./services/payout-claims.service";
import { getPayoutAddressPolicy, PayoutAddressService } from "./services/payout-address.service";
import { IssuerSuspensionAppealService } from "./services/issuer-suspension-appeal.service";
import { DividendReconciliationService } from "./services/dividend-reconciliation.service";
import { RoyaltyStatementsService } from "./services/royalty-statements.service";
import { createInvoiceCacheService } from "./services/invoice-cache.service";
import type { Server } from "http";
import path from "path";

import { createApp } from "./app";

import dataSource from "./config/database";
import { ensureDatabaseReady } from "./config/migration-startup";
import { getConfig } from "./config/env";
import { getSecretRotationStatuses } from "./config/secret-rotation";
import { logger } from "./observability/logger";
import { MetricsRegistry } from "./observability/metrics";
import { WorkerHealthRegistry } from "./observability/worker-health";

import { createAuthService } from "./services/auth.service";
import {
  createDedupedNotificationStore,
  createNotificationService,
} from "./services/notification.service";
import { InvoiceService } from "./services/invoice.service";
import {
  createInvoiceStateMachine,
  createSellerNotificationEffect,
} from "./lib/invoice-state-machine";
import {
  createNotificationDispatchEffect,
  NotificationDispatcher,
  unlessDispatched,
} from "./lib/notification-dispatcher";
import { createNotificationJobStore } from "./services/notification-job-store.service";
import { scheduleNotificationQueueMetricsJob } from "./workers/queue-metrics-reporter.worker";
import { createInvestmentNotifier, createInvestorDirectory } from "./lib/invoice-notifications";
import { Invoice } from "./models/Invoice.model";
import { createIPFSService } from "./services/ipfs.service";
import { createInvestmentService } from "./services/investment.service";
import { createSettlementService } from "./services/settlement.service";
import { createAdminSettlementService } from "./services/admin-settlement.service";
import { createMarketplaceService } from "./services/marketplace.service";
import { createInvoiceSearchService } from "./services/invoice-search.service";
import { createAdminUserService } from "./services/admin-user.service";
import { AuditService } from "./services/audit.service";
import { KycService, type KycWebhookKeyRing } from "./services/kyc.service";
import { PaymentDistributorContractService } from "./services/stellar/payment-distributor-contract.service";
import { createOnchainProjections } from "./services/onchain-projections.service";
import { InvoiceEscrowContractService } from "./services/stellar/invoice-escrow-contract.service";
import { getSorobanConfig } from "./config/stellar";
import { getContractAbiConfig } from "./config/contract-abi";
import {
  ContractAbiDriftService,
  createRpcInterfaceFetcher,
  setActiveAbiVerifier,
} from "./services/stellar/contract-abi-drift.service";
import { EventIndexerService } from "./services/stellar/event-indexer.service";
import { createInvoiceMaturityWorker, SettlementEventBus } from "./workers/invoice-maturity.worker";
import { createRatingsLeaderboardService } from "./services/ratings-leaderboard.service";
import { createDividendCycleService } from "./services/dividend-cycle.service";
import { createOnboardingService } from "./services/onboarding.service";
import {
  createSubscriptionStatusService,
  loadSubscriptionStatusCacheTtlSeconds,
} from "./services/subscription-status.service";
import { createSubscriptionHoldingProjection } from "./services/subscription-holding-projection.service";
import { createSorobanSubscriptionReader } from "./services/stellar/soroban-subscription-reader";
import { loadSubscriptionGracePolicy } from "./lib/subscription-grace-policy";
import { createSubscriptionLifecycleService } from "./services/subscription-lifecycle.service";
import {
  loadSubscriptionGraceSweepIntervalMs,
  scheduleSubscriptionGraceJob,
} from "./workers/subscription-grace.worker";
import { KeySubscription } from "./models/KeySubscription.model";
import {
  createLockUpOnFundingEffect,
  createSecondaryMarketService,
  scheduleListingExpirySweep,
} from "./services/secondary-market.service";
import { createWatchlistService } from "./services/watchlist.service";
import { createInvestorInsightsService } from "./services/investor-insights.service";
import { createSettlementWorker } from "./workers/settlement.worker";
import { scheduleAnalyticsSnapshotJob } from "./workers/analytics-snapshot.worker";
import { MaintenanceModeService } from "./services/maintenance-mode.service";
import {
  scheduleSubscriptionExpiryJob,
  buildSubscriptionExpiryNotifier,
} from "./workers/subscription-expiry.worker";
import { createFeeScheduleService } from "./services/fee-schedule.service";
import { getRedisClient } from "./config/redis";
import { createIssuerReputationService } from "./services/issuer-reputation.service";
import { createInvestorRiskProfileService } from "./services/investor-risk-profile.service";
import { createInvoiceDraftService } from "./services/invoice-draft.service";
import { createWaitlistService } from "./services/waitlist.service";
import { createBenchmarkService } from "./services/benchmark.service";
import { createReferralTierService } from "./services/referral-tier.service";
import { createYieldBoostService } from "./services/yield-boost.service";
import { createSecondaryAuctionService } from "./services/secondary-auction.service";
import { createInvestorSettlementHistoryService } from "./services/investor-settlement-history.service";
import { createInvestorAccreditationService } from "./services/investor-accreditation.service";
import { createIssuerProfileService } from "./services/issuer-profile.service";
import { SecondaryDepthService, DEPTH_SWEEP_INTERVAL_MS } from "./services/secondary-depth.service";
import { InvoiceUploadService } from "./services/invoice-upload.service";
import { createInvoiceDocumentService } from "./services/invoice-document.service";
import { createDocumentExportService } from "./services/document-export.service";
import { PendingStellarConfirmationWorker } from "./workers/reconcile-pending-stellar-state.worker";
import {
  FileHorizonCursorCheckpointStore,
  HorizonCursorHealthGuard,
} from "./services/stellar/horizon-cursor-health.service";
import { InvoiceFraudReportService } from "./services/invoice-fraud-report.service";
import { CreatorRevenueAnomalyService } from "./services/creator-revenue-anomaly.service";

export async function bootstrap(): Promise<{
  server: Server;
  settlementEvents: SettlementEventBus;
}> {
  const config = getConfig();
  const maintenanceMode = new MaintenanceModeService(config.maintenance);
  const isMaintenanceMode = () => maintenanceMode.isEnabled();

  await ensureDatabaseReady(dataSource);

  const metricsRegistry = new MetricsRegistry();
  const workerHealthRegistry = new WorkerHealthRegistry();
  const horizonCursorHealth = new HorizonCursorHealthGuard({
    store: new FileHorizonCursorCheckpointStore(
      path.resolve(process.cwd(), ".data", "horizon-cursor-checkpoints.json")
    ),
    logger,
    lagAlertThresholdLedgers: config.sorobanIndexer.lagAlertThresholdLedgers,
  });
  const fraudReportService = new InvoiceFraudReportService();
  const revenueAnomalyService = new CreatorRevenueAnomalyService();

  const authService = createAuthService(dataSource, config, logger, metricsRegistry);
  const notificationService = createNotificationService(dataSource);
  const ipfsService = createIPFSService(config.ipfs, logger);
  const documentExportService = createDocumentExportService({
    dataSource,
    ipfsService,
    tempDir: path.resolve(
      process.env.DOCUMENT_EXPORT_SHARED_DIR ?? path.join(process.cwd(), "tmp", "document-exports")
    ),
    signingSecret: config.jwt.secret,
    urlTtlMinutes: 60,
    retentionMs: parsePositiveIntegerEnv("DOCUMENT_EXPORT_RETENTION_HOURS", 24) * 60 * 60 * 1000,
    logger,
  });
  const documentExportCleanup = documentExportService.startCleanupSchedule(
    parsePositiveIntegerEnv("DOCUMENT_EXPORT_CLEANUP_INTERVAL_MS", 60 * 60 * 1000)
  );
  setImmediate(() => void documentExportService.drainQueue());
  // One state machine shared by every service that changes invoice status,
  // so transitions are validated, recorded and notified the same way.
  // Funded, settled, rejected and approved events fan out through the queued
  // dispatcher; the seller effect still covers every other status change.
  const notificationJobStore = createNotificationJobStore(dataSource);
  const notificationDispatcher = new NotificationDispatcher({
    store: createDedupedNotificationStore(dataSource),
    investors: createInvestorDirectory(dataSource),
    // #772: jobs, retry state and dead letters survive a process restart.
    jobs: notificationJobStore,
    logger,
  });
  // #1011: queue depth and oldest-pending age for the notification job store.
  const queueMetricsReporter = scheduleNotificationQueueMetricsJob(
    notificationJobStore,
    metricsRegistry,
    { logger, workerHealth: workerHealthRegistry }
  );
  // Resume jobs persisted by a previous process (including retries that were
  // scheduled before it stopped) without delaying HTTP startup.
  void notificationDispatcher.recover().catch((error) => {
    logger.error("Failed to recover persisted notification jobs", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  // Issue #779 — issuer profile; its settlement history view is refreshed
  // whenever an invoice transitions to settled.
  const issuerProfileService = createIssuerProfileService(dataSource, logger);
  // Issue #781 — registered invoice documents are soft-deleted on withdrawal.
  const invoiceDocumentService = createInvoiceDocumentService(dataSource, logger);
  const invoiceCacheService = createInvoiceCacheService({
    redisUrl: config.cache.redisUrl,
    enabled: config.cache.enabled,
    listTtlSeconds: config.cache.invoicesListTtlSeconds,
    detailTtlSeconds: config.cache.invoiceDetailTtlSeconds,
  });
  const invoiceStateMachine = createInvoiceStateMachine({
    effects: [
      async ({ invoice }) => invoiceCacheService.invalidateSellerInvoices(invoice.sellerId),
      unlessDispatched(createSellerNotificationEffect(notificationService)),
      createNotificationDispatchEffect(notificationDispatcher),
      issuerProfileService.createSettlementRefreshEffect(),
      invoiceDocumentService.createWithdrawalEffect(),
      // Issue #783 — start the secondary market lock-up when an invoice is funded.
      createLockUpOnFundingEffect(dataSource, config.secondaryMarket.lockUpPeriodSeconds),
    ],
  });
  const invoiceService = new InvoiceService({
    invoiceRepository: dataSource.getRepository(Invoice),
    ipfsService,
    dataSource,
    stateMachine: invoiceStateMachine,
  });
  // ---- Feature: Issuer Reputation (issue #593) ----
  const issuerReputationService = createIssuerReputationService(dataSource);

  // ---- Feature: Investor Risk Profile (issue #595) ----
  const investorRiskProfileService = createInvestorRiskProfileService(dataSource);

  const investmentService = createInvestmentService(
    dataSource,
    invoiceStateMachine,
    createInvestmentNotifier(notificationService, logger),
    config.suitability.required ? investorRiskProfileService : undefined,
    config.suitability
  );

  // ---- Feature: Invoice Draft Autosave (issue #594) ----
  const draftService = createInvoiceDraftService(dataSource);

  const sorobanConfig = getSorobanConfig();

  const distributor =
    sorobanConfig.paymentDistributorContractId && sorobanConfig.platformSecretKey
      ? new PaymentDistributorContractService(
          { ...sorobanConfig, contractId: sorobanConfig.paymentDistributorContractId },
          logger
        )
      : undefined;
  const distributorConfig =
    distributor && sorobanConfig.platformFeeRecipient
      ? { feeRecipient: sorobanConfig.platformFeeRecipient, feeBps: sorobanConfig.platformFeeBps }
      : undefined;

  const invoiceEscrowContract =
    sorobanConfig.escrowContractId && sorobanConfig.rpcUrl && sorobanConfig.platformSecretKey
      ? new InvoiceEscrowContractService(
          {
            ...sorobanConfig,
            contractId: sorobanConfig.escrowContractId,
            networkPassphrase: sorobanConfig.networkPassphrase,
            dataSource,
          },
          logger
        )
      : undefined;

  // Issue #889 — verify deployed contract interfaces before serving traffic,
  // then on a schedule. Drifted or unverified methods fail closed.
  const abiConfig = getContractAbiConfig({
    escrowContractId: invoiceEscrowContract?.contractId ?? "",
    paymentDistributorContractId: distributor?.contractId,
  });
  let abiTimer: NodeJS.Timeout | undefined;
  if (abiConfig.enabled && abiConfig.contracts.length > 0) {
    const abiDrift = new ContractAbiDriftService({
      contracts: abiConfig.contracts,
      fetchInterface: createRpcInterfaceFetcher(
        sorobanConfig.rpcUrl,
        sorobanConfig.networkPassphrase
      ),
      logger,
    });
    setActiveAbiVerifier(abiDrift);
    await abiDrift.verifyAll();
    if (abiConfig.intervalMs > 0) {
      abiTimer = setInterval(() => void abiDrift.verifyAll(), abiConfig.intervalMs);
      abiTimer.unref();
    }
  }

  const settlementService = createSettlementService(
    dataSource,
    distributor,
    distributorConfig,
    invoiceStateMachine,
    undefined,
    notificationService,
    issuerReputationService
  );

  const adminSettlementService =
    invoiceEscrowContract && notificationService
      ? createAdminSettlementService(
          dataSource,
          invoiceEscrowContract,
          notificationService,
          invoiceStateMachine
        )
      : undefined;

  const marketplaceService = createMarketplaceService(dataSource);
  const kycWebhookKeys: KycWebhookKeyRing = {
    current: {
      id: config.kyc.webhookKeyId,
      secret: config.kyc.webhookSecret ?? "",
    },
    ...(config.kyc.webhookPreviousSecret &&
    config.kyc.webhookPreviousKeyId &&
    config.kyc.webhookPreviousSecretExpiresAt
      ? {
          previous: {
            id: config.kyc.webhookPreviousKeyId,
            secret: config.kyc.webhookPreviousSecret,
            expiresAt: config.kyc.webhookPreviousSecretExpiresAt,
          },
        }
      : {}),
  };
  const auditService = new AuditService(dataSource);
  const kycService = new KycService(
    dataSource,
    kycWebhookKeys,
    logger,
    notificationService,
    auditService
  );

  // Keep process.env.TERMS_VERSION aligned with resolved config for services
  // that read the env directly (acknowledgement gate in InvestmentService).
  if (!process.env.TERMS_VERSION) {
    process.env.TERMS_VERSION = config.termsVersion;
  }

  // ---- Feature: Ratings Leaderboard ----
  const ratingsLeaderboardService = createRatingsLeaderboardService(dataSource, {
    redisUrl: config.cache.redisUrl,
  });

  // ---- Feature: Dividend Cycle Config ----
  const dividendCycleService = createDividendCycleService(dataSource);

  // ---- Feature: Onboarding Tour Completion ----
  const onboardingService = createOnboardingService(dataSource);

  // Read models projected from Soroban contract events: creator key buy
  // limits, the integration ACL, curve migrations, atomic swap history, creator
  // royalty earnings and holder dividend cycles.
  const projections = createOnchainProjections({ dataSource, logger });
  const dividendReconciliationService = new DividendReconciliationService(dataSource);
  const payoutReader = new PayoutRpc.Server(sorobanConfig.rpcUrl, {
    allowHttp: sorobanConfig.rpcUrl.startsWith("http://"),
  });
  let reconciliationRunning = false;
  const reconciliationTimer = setInterval(async () => {
    if (reconciliationRunning) return;
    reconciliationRunning = true;
    try {
      await dividendReconciliationService.runBatch();
      await reconcilePayoutOutcomes(dataSource, payoutReader);
    } catch {
      logger.error("Dividend reconciliation batch failed");
    } finally {
      reconciliationRunning = false;
    }
  }, 30_000);
  reconciliationTimer.unref();

  // Issue #539 — gated-content access is answered by reading the holder's
  // on-chain key balance, so the status service reads through Soroban rather
  // than a projected table. Without a configured contract there is nothing to
  // read, so the route stays unmounted rather than failing every request.
  // Issue #896 — grace periods per subscription type. Invalid or out-of-bounds
  // configuration stops startup rather than granting the wrong amount of access.
  const subscriptionGracePolicy = loadSubscriptionGracePolicy();
  const subscriptionGraceSweepIntervalMs = loadSubscriptionGraceSweepIntervalMs();
  const subscriptionLifecycle = createSubscriptionLifecycleService(dataSource, {
    policy: subscriptionGracePolicy,
    logger,
  });
  projections.eventBus.register(subscriptionLifecycle);

  const subscriptionStatusService = sorobanConfig.subscriptionContractId
    ? createSubscriptionStatusService({
        holdingReader: createSorobanSubscriptionReader({
          contractId: sorobanConfig.subscriptionContractId,
          rpcUrl: sorobanConfig.rpcUrl,
          logger,
        }),
        logger,
        cacheTtlSeconds: loadSubscriptionStatusCacheTtlSeconds(),
        gracePolicy: subscriptionGracePolicy,
        resolveSubscriptionType: async ({ wallet, keyId }) =>
          (
            await dataSource
              .getRepository(KeySubscription)
              .findOne({ where: { wallet, keyId }, select: { id: true, subscriptionType: true } })
          )?.subscriptionType ?? null,
      })
    : undefined;

  // Issue #895 — holding changes are projected into key_subscriptions and, once
  // committed, evict the affected cached entitlements. Before this, the status
  // service's own handler was never registered, so a sale stayed cached for
  // the full TTL.
  projections.eventBus.register(
    createSubscriptionHoldingProjection(dataSource, {
      statusService: subscriptionStatusService,
      logger,
    })
  );

  // ---- Feature: Secondary Market ----

  // ---- Feature: Watchlist ----
  const watchlistService = createWatchlistService(dataSource);

  // ---- Feature: Alert preferences & preview (issue #811) ----
  // HTTP only. Not handed to the event indexer: alert delivery needs
  // NOTIFICATION_SERVICE_URL, which is not configured yet.
  const investorInsightsService = createInvestorInsightsService(dataSource);

  // ---- Feature: Settlement Worker ----
  const settlementWorker = createSettlementWorker(dataSource, settlementService, isMaintenanceMode);
  const pendingStellarConfirmationWorker = invoiceEscrowContract
    ? new PendingStellarConfirmationWorker(
        dataSource,
        invoiceEscrowContract,
        logger,
        config.reconciliation.intervalMs,
        config.reconciliation.batchSize
      )
    : undefined;

  // ---- Feature: Fee Schedule Management (issue #592) ----
  const feeScheduleService = createFeeScheduleService(dataSource, getRedisClient());

  // ---- Feature: Secondary Market (fees & royalty settlement: issue #783) ----
  const secondaryDepthService = new SecondaryDepthService(dataSource, metricsRegistry);
  let sweepingDepth = false;
  const depthSweep = setInterval(async () => {
    if (sweepingDepth) return;
    sweepingDepth = true;
    try {
      await secondaryDepthService.sweep();
    } catch (error) {
      logger.error("Secondary depth sweep failed", { error });
    } finally {
      sweepingDepth = false;
    }
  }, DEPTH_SWEEP_INTERVAL_MS);
  depthSweep.unref();
  const secondaryMarketService = createSecondaryMarketService(dataSource, notificationService, {
    feeSchedule: feeScheduleService,
  });
  const listingExpirySweep = scheduleListingExpirySweep(
    secondaryMarketService,
    config.secondaryMarket.expirySweepIntervalMs
  );

  // ---- Feature: Waitlist Management (issue #599) ----
  const waitlistService = createWaitlistService(dataSource, logger);

  // Contract event indexes (#676-#679)
  const benchmarkService = createBenchmarkService(dataSource);
  const referralTierService = createReferralTierService(dataSource);
  const yieldBoostService = createYieldBoostService(dataSource);
  const secondaryAuctionService = createSecondaryAuctionService(dataSource);

  // ---- Feature: Accreditation expiry gating & renewal (issue #780) ----
  const accreditationService = createInvestorAccreditationService(dataSource, getRedisClient());

  // ---- Feature: Investor settlement history (issue #782) ----
  const settlementHistoryService = createInvestorSettlementHistoryService(dataSource);

  // All deployed Soroban contracts whose events feed the indexer. The
  // read-model projections (creator key, ACL, curve migration, atomic swap,
  // royalty, dividend) dispatch by event topic rather than contract id, so
  // their events are only ever seen if the contract that emits them is
  // actually polled here.
  const sorobanEventContractIds = Array.from(
    new Set(
      [
        config.sorobanEscrow.contractId,
        sorobanConfig.escrowContractId,
        sorobanConfig.paymentDistributorContractId,
        sorobanConfig.subscriptionContractId,
        sorobanConfig.tokenContractId,
      ].filter((id): id is string => Boolean(id))
    )
  );

  const eventIndexer =
    config.sorobanIndexer.enabled &&
    sorobanEventContractIds.length > 0 &&
    config.sorobanEscrow.rpcUrl
      ? new EventIndexerService({
          contractIds: sorobanEventContractIds,
          network: config.stellar.network,
          rpcUrl: config.sorobanEscrow.rpcUrl,
          dataSource,
          logger,
          lagAlertThresholdLedgers: config.sorobanIndexer.lagAlertThresholdLedgers,
          eventBus: projections.eventBus,
          settlementService,
          workerHealth: workerHealthRegistry,
          workerHealthName: "soroban-event-indexer",
        })
      : undefined;

  const app = createApp({
    authService,
    notificationService,
    notificationDispatcher,
    invoiceService,
    invoiceCacheService,
    investmentService,
    settlementService,
    adminSettlementService,
    marketplaceService,
    kycService,
    invoiceSearchService: createInvoiceSearchService(dataSource),
    adminUserService: createAdminUserService(dataSource, logger, auditService),
    auditService,
    suspensionAppealService: new IssuerSuspensionAppealService(
      dataSource,
      notificationService,
      logger
    ),
    payoutAddressService: new PayoutAddressService(dataSource, getPayoutAddressPolicy(), logger),
    ratingsLeaderboardService,
    dividendCycleService,
    dividendDistributionService: projections.dividendDistributionService,
    royaltyEarningsService: projections.royaltyEarningsService,
    payoutClaimsService: new PayoutClaimsService(dataSource, {
      requireApprovedPayoutAddress: getPayoutAddressPolicy().enforce,
    }),
    dividendReconciliationService,
    royaltyStatementsService: new RoyaltyStatementsService(dataSource),
    subscriptionStatusService,
    subscriptionGracePolicy,
    onboardingService,
    swapService: projections.swapService,
    aclService: projections.aclService,
    creatorKeyService: projections.creatorKeyService,
    curveMigrationService: projections.curveMigrationService,
    keyMergeProposalService: projections.keyMergeProposalService,
    secondaryMarketService,
    secondaryDepthService,
    watchlistService,
    investorInsightsService,
    settlementWorker,
    invoiceEscrowContractService: invoiceEscrowContract,
    feeScheduleService,
    issuerReputationService,
    issuerProfileService,
    invoiceDocumentService,
    invoiceUploadService: new InvoiceUploadService(dataSource, ipfsService),
    investorRiskProfileService,
    draftService,
    waitlistService,
    benchmarkService,
    referralTierService,
    yieldBoostService,
    secondaryAuctionService,
    accreditationService,
    settlementHistoryService,
    documentExportService,
    config,
    maintenanceMode,
    eventIndexer,
    logger,
    metricsEnabled: config.observability.metricsEnabled,
    workerHealthRegistry,
    horizonCursorHealth,
    fraudReportService,
    revenueAnomalyService,
  });

  const server = app.listen(config.port, () => {
    logger.info("Server running", { port: config.port });
  });
  const secretRotationTimer = setInterval(() => {
    metricsRegistry.setSecretRotationStatuses(getSecretRotationStatuses());
  }, config.secretRotation.checkIntervalMs);
  server.on("close", () => {
    eventIndexer?.stop();
    clearInterval(reconciliationTimer);
    clearInterval(abiTimer);
    clearInterval(depthSweep);
    clearInterval(secretRotationTimer);
  });

  // Settlement outcomes for notification dispatch; the state machine effects
  // above already notify sellers and investors of each status change.
  const settlementEvents = new SettlementEventBus();
  const maturityWorker = createInvoiceMaturityWorker(
    dataSource,
    settlementService,
    invoiceStateMachine,
    settlementEvents,
    config.maturity,
    logger,
    isMaintenanceMode
  );
  maturityWorker.start();

  // ---- Start daily analytics snapshot cron (midnight UTC) ----
  const snapshotScheduler = scheduleAnalyticsSnapshotJob(dataSource, { isMaintenanceMode });

  // ---- Start daily subscription expiry notification check (midnight UTC) ----
  const subscriptionExpiryNotifier = buildSubscriptionExpiryNotifier(
    dataSource,
    createNotificationService(dataSource),
    logger
  );
  const subscriptionExpiryScheduler = scheduleSubscriptionExpiryJob(
    subscriptionExpiryNotifier,
    logger
  );

  // ---- Subscription grace lifecycle (issue #896): startup catch-up, then every minute ----
  const subscriptionGraceScheduler = scheduleSubscriptionGraceJob(subscriptionLifecycle, {
    intervalMs: subscriptionGraceSweepIntervalMs,
    logger,
    isMaintenanceMode,
  });

  // ---- Start settlement worker cron (hourly) ----
  settlementWorker.start("0 * * * *");

  if (eventIndexer) {
    eventIndexer.start(config.sorobanIndexer.intervalMs);
  }

  function parsePositiveIntegerEnv(name: string, defaultValue: number): number {
    const configured = process.env[name];
    if (configured === undefined || configured.trim() === "") return defaultValue;
    const value = Number(configured);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive safe integer`);
    }
    return value;
  }
  pendingStellarConfirmationWorker?.start();

  server.on("close", () => {
    void invoiceCacheService.disconnect();
    documentExportCleanup.stop();
    if (eventIndexer) {
      eventIndexer.stop();
    }
    void maturityWorker.stop();
    snapshotScheduler.stop();
    queueMetricsReporter.stop();
    subscriptionExpiryScheduler.stop();
    subscriptionGraceScheduler.stop();
    listingExpirySweep.stop();
    settlementWorker.stop();
    if (pendingStellarConfirmationWorker) {
      void pendingStellarConfirmationWorker.stop();
    }
  });

  return { server, settlementEvents };
}

if (require.main === module) {
  bootstrap().catch((err) => {
    logger.error("Startup failed", { error: err });
    process.exit(1);
  });
}

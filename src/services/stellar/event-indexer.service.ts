import { createHash, randomUUID } from "crypto";
import { rpc as SorobanRpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { In, type DataSource, type Repository } from "typeorm";
import type { AppLogger } from "../../observability/logger";
import { logger as globalLogger } from "../../observability/logger";
import { Investment } from "../../models/Investment.model";
import { isInvestmentFundingMemo } from "../../utils/stellar-memo";
import { Invoice } from "../../models/Invoice.model";
import { SorobanEventLog } from "../../models/SorobanEventLog.model";
import {
  SorobanEventProjectionState,
  type SorobanProjectionStatus,
} from "../../models/SorobanEventProjectionState.model";
import { SorobanIndexerCheckpoint } from "../../models/SorobanIndexerCheckpoint.model";
import { IndexerControlAuditLog } from "../../models/IndexerControlAuditLog.model";
import type { WorkerHealthRegistry } from "../../observability/worker-health";
import { InvestmentStatus, InvoiceStatus } from "../../types/enums";
import type { DecodedSorobanEvent } from "../../types/soroban.types";
import type { ContractEventBus } from "../contract-event-bus.service";
import type { SettlementService } from "../settlement.service";
import { scaledBigIntToDecimalString } from "../../lib/decimal-bigint";
import type { InvestorInsightsService } from "../investor-insights.service";
import {
  parseLedgerTime,
  processingLagMs,
  type InvalidLedgerTimeReason,
  type LedgerTimeResult,
} from "../../lib/ledger-time";
import { recordReliabilityMetric } from "../../observability/reliability-metrics";

export type NewStreamBackfillPolicy = "backfill_from_genesis" | "resume_from_legacy";

export type CheckpointResumeAction =
  | "resume_checkpoint"
  | "migrated_legacy_checkpoint"
  | "backfill_expanded_stream"
  | "resume_event_log"
  | "start_from_genesis";

export interface CheckpointResumeDecision {
  checkpointKey: string;
  network: string;
  contractIds: string[];
  policy: NewStreamBackfillPolicy;
  action: CheckpointResumeAction;
  resumeLedger: number;
  legacyCheckpointKey?: string;
  legacyLedger?: number;
  reason: string;
}

export interface EventIndexerServiceDependencies {
  contractIds: string[];
  network?: string;
  newStreamBackfillPolicy?: NewStreamBackfillPolicy;
  rpcUrl?: string;
  server?: SorobanRpc.Server;
  dataSource?: DataSource;
  logger?: AppLogger;
  eventLogRepository?: Repository<SorobanEventLog>;
  projectionStateRepository?: Repository<SorobanEventProjectionState>;
  checkpointRepository?: Repository<SorobanIndexerCheckpoint>;
  invoiceRepository?: Repository<Invoice>;
  investmentRepository?: Repository<Investment>;
  investorInsightsService?: InvestorInsightsService;
  lagAlertThresholdLedgers?: number;
  batchSize?: number;
  eventBus?: ContractEventBus;
  settlementService?: SettlementService;
  /** Optional: reports each poll cycle's outcome for admin health diagnostics (#1010). */
  workerHealth?: WorkerHealthRegistry;
  /** Name under which this indexer's poll cycles report to `workerHealth`. */
  workerHealthName?: string;
}

/** A poll cycle running longer than this without a success is stale (#1010). */
export const EVENT_INDEXER_STALE_AFTER_SECONDS = 600;

export interface PollEventsOptions {
  startLedger?: number;
  limit?: number;
  cursor?: string;
}

interface CheckpointProgress {
  ledgerSequence: number;
  eventCursor: string | null;
}

interface EventPage {
  events: DecodedSorobanEvent[];
  nextCursor: string | undefined;
  latestLedger: number;
}

export class EventIndexerService {
  readonly contractIds: string[];
  private readonly normalizedContractIds: string[];
  private readonly network: string;
  private readonly newStreamBackfillPolicy: NewStreamBackfillPolicy;
  private readonly rpcServer: SorobanRpc.Server;
  private readonly dataSource?: DataSource;
  private readonly logger: AppLogger;
  private readonly eventLogRepository?: Repository<SorobanEventLog>;
  private readonly projectionStateRepository?: Repository<SorobanEventProjectionState>;
  private readonly checkpointRepository?: Repository<SorobanIndexerCheckpoint>;
  private readonly invoiceRepository?: Repository<Invoice>;
  private readonly investmentRepository?: Repository<Investment>;
  private readonly investorInsightsService?: InvestorInsightsService;
  private readonly settlementService?: SettlementService;
  private readonly checkpointId: string;
  private readonly leaseOwner = randomUUID();
  private readonly lagAlertThresholdLedgers: number;
  private readonly batchSize: number;
  private readonly eventBus?: ContractEventBus;
  private readonly workerHealth?: WorkerHealthRegistry;
  private readonly workerHealthName: string;

  private intervalHandle: NodeJS.Timeout | null = null;
  private lastIndexedLedger = 0;
  private latestObservedLedger = 0;
  private latestLedgerSeen = 0;
  private eventCursor: string | null = null;
  private nextCursor?: string;
  private polling = false;
  private pollInFlight = false;
  private lagAlertActive = false;
  private lastResumeDecision: CheckpointResumeDecision | null = null;

  public static resolveNetworkIdentifier(network?: string, rpcUrl?: string): string {
    const explicit = network?.trim().toLowerCase();
    if (explicit) {
      return explicit;
    }

    const normalizedRpcUrl = rpcUrl?.trim().toLowerCase() ?? "";
    if (normalizedRpcUrl.includes("mainnet") || normalizedRpcUrl.includes("pubnet")) {
      return "mainnet";
    }
    if (normalizedRpcUrl.includes("futurenet")) {
      return "futurenet";
    }
    return "testnet";
  }

  public static deriveCheckpointKey(network: string, contractIds: string[]): string {
    const normalizedNetwork = network.trim().toLowerCase();
    const normalizedContracts = Array.from(
      new Set(contractIds.map((id) => id.trim()).filter(Boolean))
    ).sort();
    const digest = createHash("sha256")
      .update(`${normalizedNetwork}\0${normalizedContracts.join(",")}`)
      .digest("hex");
    return `soroban:${normalizedNetwork}:${digest}`;
  }

  constructor(dependencies: EventIndexerServiceDependencies) {
    const cleanedContractIds = (dependencies.contractIds ?? [])
      .map((id) => id.trim())
      .filter(Boolean);
    if (cleanedContractIds.length === 0) {
      throw new Error("At least one contractId is required.");
    }

    this.contractIds = Array.from(new Set(cleanedContractIds));
    this.normalizedContractIds = [...this.contractIds].sort();
    this.network = EventIndexerService.resolveNetworkIdentifier(
      dependencies.network,
      dependencies.rpcUrl
    );
    this.newStreamBackfillPolicy = dependencies.newStreamBackfillPolicy ?? "backfill_from_genesis";
    this.checkpointId = EventIndexerService.deriveCheckpointKey(
      this.network,
      this.normalizedContractIds
    );
    this.logger = dependencies.logger ?? globalLogger;
    this.dataSource = dependencies.dataSource;
    this.investorInsightsService = dependencies.investorInsightsService;
    this.lagAlertThresholdLedgers = dependencies.lagAlertThresholdLedgers ?? 100;
    this.batchSize = dependencies.batchSize ?? 100;
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize <= 0) {
      throw new Error("batchSize must be a positive safe integer.");
    }
    this.eventBus = dependencies.eventBus;
    this.settlementService = dependencies.settlementService;
    this.workerHealth = dependencies.workerHealth;
    this.workerHealthName =
      dependencies.workerHealthName ?? `soroban-event-indexer:${this.checkpointId}`;
    this.workerHealth?.register(this.workerHealthName, EVENT_INDEXER_STALE_AFTER_SECONDS);

    if (dependencies.server) {
      this.rpcServer = dependencies.server;
    } else {
      const url = dependencies.rpcUrl ?? "https://soroban-testnet.stellar.org";
      this.rpcServer = new SorobanRpc.Server(url, {
        allowHttp: url.startsWith("http://"),
      });
    }

    if (dependencies.eventLogRepository) {
      this.eventLogRepository = dependencies.eventLogRepository;
    } else if (this.dataSource) {
      this.eventLogRepository = this.dataSource.getRepository(SorobanEventLog);
    }

    if (dependencies.projectionStateRepository) {
      this.projectionStateRepository = dependencies.projectionStateRepository;
    } else if (this.dataSource) {
      this.projectionStateRepository = this.dataSource.getRepository(SorobanEventProjectionState);
    } else if (this.eventLogRepository?.manager) {
      this.projectionStateRepository =
        this.eventLogRepository.manager.getRepository(SorobanEventProjectionState);
    }

    if (dependencies.checkpointRepository) {
      this.checkpointRepository = dependencies.checkpointRepository;
    } else if (this.dataSource) {
      this.checkpointRepository = this.dataSource.getRepository(SorobanIndexerCheckpoint);
    }

    if (dependencies.invoiceRepository) {
      this.invoiceRepository = dependencies.invoiceRepository;
    } else if (this.dataSource) {
      this.invoiceRepository = this.dataSource.getRepository(Invoice);
    }

    if (dependencies.investmentRepository) {
      this.investmentRepository = dependencies.investmentRepository;
    } else if (this.dataSource) {
      this.investmentRepository = this.dataSource.getRepository(Investment);
    }
  }

  public getCheckpointKey(): string {
    return this.checkpointId;
  }

  public getNetwork(): string {
    return this.network;
  }

  public getBackfillPolicy(): NewStreamBackfillPolicy {
    return this.newStreamBackfillPolicy;
  }

  public getLastResumeDecision(): CheckpointResumeDecision | null {
    return this.lastResumeDecision;
  }

  public decodeEvent(rawEvent: SorobanRpc.Api.GetEventsResponse["events"][0]): DecodedSorobanEvent {
    const decodedTopics: unknown[] = [];

    if (rawEvent.topic) {
      for (const topicXdr of rawEvent.topic) {
        try {
          const scVal =
            typeof topicXdr === "string"
              ? xdr.ScVal.fromXDR(topicXdr, "base64")
              : (topicXdr as unknown as xdr.ScVal);
          decodedTopics.push(scValToNative(scVal));
        } catch {
          decodedTopics.push(topicXdr);
        }
      }
    }

    let decodedData: unknown = null;
    if (rawEvent.value) {
      try {
        const scVal =
          typeof rawEvent.value === "string"
            ? xdr.ScVal.fromXDR(rawEvent.value, "base64")
            : (rawEvent.value as unknown as xdr.ScVal);
        decodedData = scValToNative(scVal);
      } catch {
        decodedData = rawEvent.value;
      }
    }

    const primaryTopic =
      decodedTopics.length > 0 && typeof decodedTopics[0] === "string"
        ? (decodedTopics[0] as string)
        : String(decodedTopics[0] ?? "unknown");

    const rawRecord = rawEvent as unknown as Record<string, unknown>;
    const contractIdStr = rawEvent.contractId
      ? typeof rawRecord.contractId === "string"
        ? (rawRecord.contractId as string)
        : typeof (rawEvent.contractId as unknown as { contractId?: () => string }).contractId ===
            "function"
          ? (rawEvent.contractId as unknown as { contractId: () => string }).contractId()
          : String(rawEvent.contractId)
      : "";

    const txHash =
      typeof rawRecord.txHash === "string"
        ? rawRecord.txHash
        : typeof rawRecord.pagingToken === "string"
          ? rawRecord.pagingToken
          : rawEvent.id;
    // Same strict parser ingestion uses: a lenient `new Date()` would accept
    // zone-less or impossible dates (Feb 30 rolls forward to March).
    const occurredAt = parseLedgerTime(rawEvent.ledgerClosedAt);

    return {
      id: rawEvent.id,
      contractId: contractIdStr,
      ledger: Number(rawEvent.ledger),
      ledgerClosedAt: rawEvent.ledgerClosedAt,
      occurredAt: occurredAt.ok ? occurredAt.value : undefined,
      txHash,
      topic: primaryTopic,
      topics: decodedTopics,
      data: decodedData,
      inSuccessfulContractCall: rawEvent.inSuccessfulContractCall ?? true,
    };
  }

  public async pollContractEvents(options: PollEventsOptions = {}): Promise<DecodedSorobanEvent[]> {
    const startLedger = options.startLedger ?? (await this.getLastIndexedLedger()) + 1;
    const page = await this.fetchEventPage({
      startLedger,
      cursor: options.cursor,
      limit: options.limit,
    });
    return page.events;
  }

  private async fetchEventPage(options: {
    startLedger: number;
    cursor?: string;
    limit?: number;
  }): Promise<EventPage> {
    const limit = options.limit ?? this.batchSize;
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error("limit must be a positive safe integer.");
    }
    const pageLimit = Math.min(limit, this.batchSize);
    const requestParams: SorobanRpc.Server.GetEventsRequest = {
      filters: [],
      limit: pageLimit,
    };
    for (let index = 0; index < this.contractIds.length; index += 5) {
      requestParams.filters?.push({
        type: "contract",
        contractIds: this.contractIds.slice(index, index + 5),
      });
    }

    if (options.cursor) {
      requestParams.cursor = options.cursor;
    } else if (options.startLedger > 1) {
      requestParams.startLedger = options.startLedger;
    }

    try {
      const response = await this.rpcServer.getEvents(requestParams);
      const responseWithCursor = response as SorobanRpc.Api.GetEventsResponse & { cursor?: string };
      const nextCursor = responseWithCursor.cursor || undefined;
      if (nextCursor && nextCursor === options.cursor) {
        throw this.repeatedCursorError(nextCursor);
      }
      if ((response.events?.length ?? 0) > pageLimit) {
        throw new Error(
          `Soroban RPC exceeded the requested page size for stream ${this.checkpointId} ` +
            `(requested=${pageLimit}, received=${response.events?.length ?? 0}).`,
        );
      }

      this.latestObservedLedger = Math.max(this.latestObservedLedger, response.latestLedger ?? 0);
      this.latestLedgerSeen = Math.max(this.latestLedgerSeen, response.latestLedger ?? 0);

      const events = (response.events ?? []).map((event) => this.decodeEvent(event));
      this.logger.info("Polled Soroban contract event page", {
        checkpointKey: this.checkpointId,
        startLedger: options.startLedger,
        cursor: options.cursor,
        nextCursor,
        eventCount: events.length,
      });
      return {
        events,
        nextCursor,
        latestLedger: response.latestLedger ?? 0,
      };
    } catch (error) {
      this.logger.error("Failed to poll Soroban contract event page", {
        err: error,
        checkpointKey: this.checkpointId,
        network: this.network,
        contractIds: this.normalizedContractIds,
        startLedger: options.startLedger,
        cursor: options.cursor,
      });
      throw error;
    }
  }

        const response = await this.rpcServer.getEvents(params);
        const responseWithCursor = response as SorobanRpc.Api.GetEventsResponse & {
          cursor?: string;
        };

  private async getCheckpointProgress(): Promise<CheckpointProgress> {
    if (this.checkpointRepository) {
      const checkpoint = await this.checkpointRepository.findOne({
        where: { checkpointKey: this.getCheckpointKey() },
      });
      if (checkpoint) {
        return {
          ledgerSequence: Number(checkpoint.ledgerSequence),
          eventCursor: checkpoint.eventCursor ?? null,
        };
      }
    }

    return {
      ledgerSequence: await this.getLastIndexedLedger(),
      eventCursor: this.eventCursor,
    };
  }

  public async processContractEvents(options: PollEventsOptions = {}): Promise<number> {
    const progress = await this.getCheckpointProgress();
    const startLedger = options.startLedger ?? progress.ledgerSequence + 1;
    let cursor =
      options.cursor ??
      (options.startLedger === undefined ? progress.eventCursor ?? undefined : undefined);
    const seenCursors = new Set<string>();
    if (cursor) seenCursors.add(cursor);
    let processedCount = 0;
    let currentLedger = options.startLedger === undefined ? progress.ledgerSequence : startLedger - 1;
    let nextStartLedger = startLedger;

    do {
      const page = await this.fetchEventPage({
        startLedger: nextStartLedger,
        cursor,
        limit: options.limit,
      });
      if (page.nextCursor && seenCursors.has(page.nextCursor)) {
        throw this.repeatedCursorError(page.nextCursor);
      }

      const completedLedger = page.nextCursor
        ? currentLedger
        : Math.max(
            currentLedger,
            page.latestLedger,
            ...page.events.map((event) => event.ledger),
          );
      processedCount += await this.ingestEvents(page.events, {
        ledgerSequence: completedLedger,
        eventCursor: page.nextCursor ?? null,
      });

      if (page.nextCursor) seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
      currentLedger = completedLedger;
      nextStartLedger = currentLedger + 1;
    } while (cursor);

    const lastIndexedLedger = await this.getLastIndexedLedger();
    const lag = Math.max(0, this.latestLedgerSeen - lastIndexedLedger);
    if (lag >= this.lagAlertThresholdLedgers && !this.lagAlertActive) {
      this.lagAlertActive = true;
      this.logger.warn("Soroban event indexer is behind the latest ledger", {
        latestLedger: this.latestLedgerSeen,
        lastIndexedLedger,
        lagLedgers: lag,
        thresholdLedgers: this.lagAlertThresholdLedgers,
      });
    } else if (lag < this.lagAlertThresholdLedgers) {
      this.lagAlertActive = false;
    }

    return processedCount;
  }

  public async ingestEvents(
    events: DecodedSorobanEvent[],
    progress?: CheckpointProgress
  ): Promise<number> {
    const fencingToken = await this.acquireCheckpointLease();
    if (fencingToken === null) {
      this.logger.info("Soroban indexer batch is leased by another worker", {
        checkpointKey: this.checkpointId,
      });
      if (progress !== undefined) {
        throw new Error(
          `Soroban indexer stream ${this.checkpointId} is leased by another worker; page was not committed.`,
        );
      }
      return 0;
    }

    try {
      return await this.ingestClaimedEvents(events, fencingToken, progress);
    } finally {
      if (fencingToken !== undefined) await this.releaseCheckpointLease(fencingToken);
    }
  }

  private async ingestClaimedEvents(
    events: DecodedSorobanEvent[],
    fencingToken?: string,
    progress?: CheckpointProgress
  ): Promise<number> {
    let processedCount = 0;
    let highestProcessedLedger = this.lastIndexedLedger;

    for (const incoming of events) {
      if (fencingToken && !(await this.renewCheckpointLease(fencingToken))) {
        throw new Error("Soroban indexer batch lease was lost.");
      }
      const eventId = incoming.id || `${incoming.txHash}:${incoming.topic}:${incoming.ledger}`;
      try {
        const existingLog = this.eventLogRepository
          ? await this.eventLogRepository.findOne({
              where: { contractId: incoming.contractId, eventId },
            })
          : null;

        if (existingLog?.processed) {
          highestProcessedLedger = Math.max(highestProcessedLedger, incoming.ledger);
          processedCount++;
          continue;
        }

        const existing = this.eventLogRepository
          ? await this.eventLogRepository.findOne({
              where: { contractId: incoming.contractId, eventId },
            })
          : null;

        const receipts =
          !existing?.processed && this.dataSource?.options.type === "postgres"
            ? await this.dataSource.query(
                `SELECT 1 FROM event_replay_receipts WHERE source = $1 AND scope = $2 AND event_id = $3`,
                ["soroban_event_logs", incoming.contractId, eventId]
              )
            : [];
        if (existing?.processed || receipts.length > 0) {
          processedCount++;
          continue;
        }

        // Issue #757: Failed contract invocations must not mutate off-chain
        // projections (invoices, investments, insights, or event bus handlers).
        // Persist the raw event for diagnostics and advance the ledger watermark
        // without counting it as a successfully applied business transition.
        if (!incoming.inSuccessfulContractCall) {
          this.logger.warn("Ignoring Soroban event from failed contract call", {
            eventId,
            contractId: incoming.contractId,
            ledger: incoming.ledger,
            topic: incoming.topic,
            txHash: incoming.txHash,
          });

          if (this.eventLogRepository && !existingLog) {
            const parsedTime = parseLedgerTime(incoming.ledgerClosedAt);
            const logEntry = this.eventLogRepository.create({
              eventId,
              contractId: incoming.contractId,
              ledgerSequence: incoming.ledger.toString(),
              topic: incoming.topic,
              txHash: incoming.txHash,
              payload: {
                topics: incoming.topics,
                data: incoming.data,
                ledgerClosedAt: incoming.ledgerClosedAt,
                inSuccessfulContractCall: false,
              },
              ledgerClosedAt: parsedTime.ok ? parsedTime.value : null,
              processed: false,
            });
            await this.eventLogRepository.save(logEntry);
          }

          highestProcessedLedger = Math.max(highestProcessedLedger, incoming.ledger);
          continue;
        }

        // Issue #812: the first valid ledger time stored for an event is
        // authoritative. A replay may fill a missing value but never replaces
        // one, and projections always see the stored time.
        const ledgerTime = this.resolveLedgerTime(incoming, eventId, existingLog?.ledgerClosedAt);
        if (!ledgerTime.ok) {
          await this.quarantine(incoming, eventId, existingLog, ledgerTime.reason);
          // Advance past it so one bad event cannot stall the indexer; the
          // quarantined row keeps the payload for remediation and replay.
          highestProcessedLedger = Math.max(highestProcessedLedger, incoming.ledger);
          continue;
        }
        const event: DecodedSorobanEvent = {
          ...incoming,
          ledgerClosedAt: ledgerTime.value.toISOString(),
          occurredAt: ledgerTime.value,
        };

        if (this.eventLogRepository) {
          if (existingLog) {
            await this.eventLogRepository.update(
              { contractId: event.contractId, eventId },
              {
                processed: false,
                // Fill only: an existing ledger time is never overwritten.
                ...(existingLog.ledgerClosedAt ? {} : { ledgerClosedAt: ledgerTime.value }),
              }
            );
          } else {
            const logEntry = this.eventLogRepository.create({
              eventId,
              contractId: event.contractId,
              ledgerSequence: event.ledger.toString(),
              topic: event.topic,
              txHash: event.txHash,
              payload: {
                topics: event.topics,
                data: event.data,
                // The raw value as received, kept for audit.
                ledgerClosedAt: incoming.ledgerClosedAt,
              },
              ledgerClosedAt: ledgerTime.value,
              processed: false,
            });
            await this.eventLogRepository.save(logEntry);
          }
        }

        if (fencingToken && !(await this.renewCheckpointLease(fencingToken))) {
          throw new Error("Soroban indexer batch lease was lost before projection.");
        }
        const applied = await this.applyEventStateTransition(event);
        if (!applied) {
          highestProcessedLedger = Math.max(highestProcessedLedger, event.ledger);
          continue;
        }
        await this.investorInsightsService?.processEvent(event);

        if (this.eventBus) {
          const handlerIds = this.eventBus.handlerIdsFor(event.topic);
          const states = await this.loadProjectionStates(event.contractId, eventId, handlerIds);
          const completedHandlerIds = handlerIds.filter(
            (handlerId) => states.get(handlerId)?.status === "completed"
          );
          const deadLetterHandlerIds = handlerIds.filter(
            (handlerId) => states.get(handlerId)?.status === "dead_letter"
          );
          const dispatch = await this.eventBus.dispatchWithOutcomes(event, {
            completedHandlerIds,
            deadLetterHandlerIds,
            onHandlerSuccess: async (handlerId) => {
              const prior = states.get(handlerId);
              await this.saveProjectionState(
                event.contractId,
                eventId,
                handlerId,
                "completed",
                prior?.attempts ?? 0,
                null
              );
            },
            onHandlerFailure: async (handlerId, error) => {
              const prior = states.get(handlerId);
              const attempts = (prior?.attempts ?? 0) + 1;
              const status =
                attempts >= this.maxProjectionAttempts ? "dead_letter" : "pending";
              await this.saveProjectionState(
                event.contractId,
                eventId,
                handlerId,
                status,
                attempts,
                this.formatProjectionError(error)
              );
              return status === "dead_letter" ? "dead_letter" : "retryable";
            },
          });
          projectionStatuses.push(
            ...dispatch.outcomes.map(({ status }) =>
              status === "retryable" ? "pending" : status
            )
          );
        }

        const hasRetryableProjection = projectionStatuses.includes("pending");
        const hasDeadLetterProjection = projectionStatuses.includes("dead_letter");
        if (hasRetryableProjection || hasDeadLetterProjection) {
          const completionStatus = hasRetryableProjection ? "retryable" : "dead_letter";
          if (this.eventLogRepository) {
            await this.eventLogRepository.update(
              { contractId: event.contractId, eventId },
              { completionStatus }
            );
          }
          if (hasRetryableProjection) {
            throw new Error(`Soroban event ${eventId} has retryable projection failures.`);
          }
          this.logger.error("Soroban event reached dead-letter completion state", {
            eventId,
            contractId: event.contractId,
            topic: event.topic,
            ledger: event.ledger,
          });
          highestProcessedLedger = Math.max(highestProcessedLedger, event.ledger);
          continue;
        }

        const processedAt = new Date();
        if (this.eventLogRepository) {
          await this.eventLogRepository.update(
            { contractId: event.contractId, eventId },
            {
              processed: true,
              processedAt,
              completionStatus: "complete",
              // A replay that arrives with a valid time releases a quarantined event.
              quarantineReason: null,
              quarantinedAt: null,
            }
          );
        }
        const lagMs = processingLagMs(ledgerTime.value, processedAt);
        if (lagMs !== null) {
          this.logger.debug("Processed Soroban event", {
            eventId,
            topic: event.topic,
            ledgerClosedAt: ledgerTime.value.toISOString(),
            processedAt: processedAt.toISOString(),
            processingLagMs: lagMs,
          });
        }

        highestProcessedLedger = Math.max(highestProcessedLedger, event.ledger);
        processedCount++;
      } catch (err) {
        this.logger.error("Error processing Soroban event", {
          err,
          eventId: incoming.id,
          topic: incoming.topic,
        });
        throw err;
      }
    }

    const checkpointProgress = progress ?? {
      ledgerSequence: Math.max(highestProcessedLedger, this.latestObservedLedger),
      eventCursor: null,
    };
    if (
      progress !== undefined ||
      checkpointProgress.ledgerSequence > 0 ||
      checkpointProgress.eventCursor !== null
    ) {
      await this.saveCheckpoint(
        checkpointProgress.ledgerSequence,
        fencingToken,
        checkpointProgress.eventCursor,
      );
    }

    return processedCount;
  }

  private async runProjection(
    event: DecodedSorobanEvent,
    eventId: string,
    handlerId: string,
    project: () => Promise<void>
  ): Promise<SorobanProjectionStatus> {
    const state = await this.getProjectionState(event.contractId, eventId, handlerId);
    if (state?.status === "completed" || state?.status === "dead_letter") {
      return state.status;
    }

    try {
      await project();
    } catch (error) {
      if (!this.projectionStateRepository) throw error;
      const attempts = (state?.attempts ?? 0) + 1;
      const status = attempts >= this.maxProjectionAttempts ? "dead_letter" : "pending";
      await this.saveProjectionState(
        event.contractId,
        eventId,
        handlerId,
        status,
        attempts,
        this.formatProjectionError(error)
      );
      this.logger.error("Soroban projection failed", {
        err: error,
        eventId,
        contractId: event.contractId,
        topic: event.topic,
        handler: handlerId,
        attempts,
        status,
      });
      return status;
    }

    await this.saveProjectionState(
      event.contractId,
      eventId,
      handlerId,
      "completed",
      state?.attempts ?? 0,
      null
    );
    return "completed";
  }

  private async getProjectionState(
    contractId: string,
    eventId: string,
    handlerId: string
  ): Promise<SorobanEventProjectionState | null> {
    return (
      (await this.projectionStateRepository?.findOne({
        where: { contractId, eventId, handlerId },
      })) ?? null
    );
  }

  private async loadProjectionStates(
    contractId: string,
    eventId: string,
    handlerIds: string[]
  ): Promise<Map<string, SorobanEventProjectionState>> {
    if (!this.projectionStateRepository || handlerIds.length === 0) return new Map();
    const states = await this.projectionStateRepository.find({
      where: handlerIds.map((handlerId) => ({ contractId, eventId, handlerId })),
    });
    return new Map(states.map((state) => [state.handlerId, state]));
  }

  private async saveProjectionState(
    contractId: string,
    eventId: string,
    handlerId: string,
    status: SorobanProjectionStatus,
    attempts: number,
    lastError: string | null
  ): Promise<void> {
    if (!this.projectionStateRepository) return;
    const completedAt = status === "completed" ? new Date() : null;
    await this.projectionStateRepository.save(
      this.projectionStateRepository.create({
        contractId,
        eventId,
        handlerId,
        status,
        attempts,
        lastError,
        completedAt,
      })
    );
  }

  private formatProjectionError(error: unknown): string {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return message.slice(0, 4000);
  }

  /**
   * Pick the ledger time to process an event with. A stored value always
   * wins; a replay carrying a different time is logged and ignored, since
   * ledger time is fixed once the ledger closes.
   */
  private resolveLedgerTime(
    event: DecodedSorobanEvent,
    eventId: string,
    stored: Date | null | undefined
  ): LedgerTimeResult {
    const incoming = parseLedgerTime(event.ledgerClosedAt);
    if (stored) {
      const storedTime = new Date(stored);
      if (incoming.ok && incoming.value.getTime() !== storedTime.getTime()) {
        recordReliabilityMetric("indexer_ledger_time_conflicts");
        this.logger.warn(
          "Replayed event carried a different ledger time; keeping the stored value",
          {
            eventId,
            storedLedgerClosedAt: storedTime.toISOString(),
            replayedLedgerClosedAt: incoming.value.toISOString(),
          }
        );
      }
      return { ok: true, value: storedTime };
    }
    return incoming;
  }

  /**
   * Record an event whose ledger time is invalid without projecting it.
   * The row stays `processed = false`, so retention never archives it, and
   * a later replay with a valid time releases it.
   */
  private async quarantine(
    event: DecodedSorobanEvent,
    eventId: string,
    existingLog: SorobanEventLog | null,
    reason: InvalidLedgerTimeReason
  ): Promise<void> {
    const quarantineReason = `invalid_ledger_time:${reason}`;
    recordReliabilityMetric("indexer_events_quarantined");
    this.logger.warn("Quarantined Soroban event with an invalid ledger time", {
      eventId,
      topic: event.topic,
      ledger: event.ledger,
      reason,
      rawLedgerClosedAt: event.ledgerClosedAt ?? null,
    });

    if (!this.eventLogRepository) return;
    if (existingLog) {
      if (existingLog.quarantinedAt) return;
      await this.eventLogRepository.update(
        { eventId },
        { quarantineReason, quarantinedAt: new Date() }
      );
      return;
    }
    await this.eventLogRepository.save(
      this.eventLogRepository.create({
        eventId,
        contractId: event.contractId,
        ledgerSequence: event.ledger.toString(),
        topic: event.topic,
        txHash: event.txHash,
        payload: {
          topics: event.topics,
          data: event.data,
          ledgerClosedAt: event.ledgerClosedAt ?? null,
        },
        ledgerClosedAt: null,
        processed: false,
        quarantineReason,
        quarantinedAt: new Date(),
      })
    );
  }

  public async saveCheckpoint(
    ledgerSequence: number,
    fencingToken?: string,
    eventCursor: string | null = null
  ): Promise<void> {
    if (!Number.isInteger(ledgerSequence) || ledgerSequence < 0) {
      throw new Error("ledgerSequence must be a non-negative integer.");
    }

    if (this.checkpointRepository) {
      const checkpointKey = this.getCheckpointKey();

      if (typeof this.checkpointRepository.query === "function") {
        const driverType =
          this.dataSource?.options.type ??
          this.checkpointRepository.manager?.connection?.options?.type;

        if (driverType === "sqlite" || driverType === "better-sqlite3") {
          await this.checkpointRepository.query(
            `INSERT INTO "soroban_indexer_checkpoints" ("checkpoint_key", "ledger_sequence", "event_cursor", "updated_at")
             VALUES (?, ?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT ("checkpoint_key")
             DO UPDATE SET
               "ledger_sequence" = MAX(CAST("soroban_indexer_checkpoints"."ledger_sequence" AS INTEGER), CAST(excluded."ledger_sequence" AS INTEGER)),
               "event_cursor" = excluded."event_cursor",
               "updated_at" = CURRENT_TIMESTAMP
             WHERE 1 = 1
             ${fencingToken ? `AND "soroban_indexer_checkpoints"."fencing_token" = ?` : ""}`,
            fencingToken
              ? [checkpointKey, ledgerSequence.toString(), fencingToken]
              : [checkpointKey, ledgerSequence.toString()]
          );
        } else {
          await this.checkpointRepository.query(
            `INSERT INTO "soroban_indexer_checkpoints" ("checkpoint_key", "ledger_sequence", "event_cursor", "updated_at")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("checkpoint_key")
             DO UPDATE SET
               "ledger_sequence" = GREATEST("soroban_indexer_checkpoints"."ledger_sequence", EXCLUDED."ledger_sequence"),
               "event_cursor" = EXCLUDED."event_cursor",
               "updated_at" = CURRENT_TIMESTAMP
             WHERE TRUE
             ${fencingToken ? `AND "soroban_indexer_checkpoints"."fencing_token" = $4` : ""}`,
            fencingToken
              ? [checkpointKey, ledgerSequence.toString(), fencingToken]
              : [checkpointKey, ledgerSequence.toString()]
          );
        }
        if (fencingToken) {
          const current = await this.checkpointRepository.findOne({
            where: { checkpointKey },
          });
          if (current?.fencingToken !== fencingToken || current.leaseOwner !== this.leaseOwner) {
            throw new Error("Soroban indexer batch lease was lost before checkpoint commit.");
          }
        }
      } else {
        const checkpoint = await this.checkpointRepository.findOne({
          where: { checkpointKey },
        });

        const durableLedger = Number(checkpoint?.ledgerSequence ?? 0);
        if (fencingToken && checkpoint?.fencingToken !== fencingToken) {
          throw new Error("Soroban indexer batch lease was lost before checkpoint commit.");
        }
        const durableCursor = checkpoint?.eventCursor ?? null;
        if (ledgerSequence <= durableLedger && eventCursor === durableCursor) {
          this.lastIndexedLedger = Math.max(this.lastIndexedLedger, durableLedger);
          return;
        }

        await this.checkpointRepository.save(
          this.checkpointRepository.create({
            ...(checkpoint ?? {}),
            checkpointKey,
            ledgerSequence: ledgerSequence.toString(),
          })
        );
      }
    }

    this.eventCursor = eventCursor;
    this.lastIndexedLedger = Math.max(this.lastIndexedLedger, ledgerSequence);
  }

  private async acquireCheckpointLease(): Promise<string | null | undefined> {
    const repository = this.checkpointRepository;
    if (!repository || typeof repository.createQueryBuilder !== "function") return undefined;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30_000);
    await repository
      .createQueryBuilder()
      .insert()
      .into(SorobanIndexerCheckpoint)
      .values({
        checkpointKey: this.checkpointId,
        ledgerSequence: "0",
        leaseOwner: null,
        leaseExpiresAt: null,
        fencingToken: "0",
      })
      .orIgnore()
      .execute();
    const claimed = await repository
      .createQueryBuilder()
      .update(SorobanIndexerCheckpoint)
      .set({
        leaseOwner: this.leaseOwner,
        leaseExpiresAt: expiresAt,
        fencingToken: () => '"fencing_token" + 1',
      })
      .where("checkpoint_key = :checkpointKey", { checkpointKey: this.checkpointId })
      .andWhere("(lease_expires_at IS NULL OR lease_expires_at <= :now OR lease_owner = :owner)", {
        now,
        owner: this.leaseOwner,
      })
      .execute();
    if ((claimed.affected ?? 0) !== 1) return null;
    const row = await repository.findOne({ where: { checkpointKey: this.checkpointId } });
    if (!row || row.leaseOwner !== this.leaseOwner) return null;
    return row.fencingToken;
  }

  private async renewCheckpointLease(fencingToken: string): Promise<boolean> {
    const repository = this.checkpointRepository;
    if (!repository) return false;
    const now = new Date();
    const result = await repository
      .createQueryBuilder()
      .update(SorobanIndexerCheckpoint)
      .set({ leaseExpiresAt: new Date(now.getTime() + 30_000) })
      .where(
        "checkpoint_key = :checkpointKey AND lease_owner = :owner AND fencing_token = :fencingToken AND lease_expires_at > :now",
        {
          checkpointKey: this.checkpointId,
          owner: this.leaseOwner,
          fencingToken,
          now,
        }
      )
      .execute();
    return (result.affected ?? 0) === 1;
  }

  private async releaseCheckpointLease(fencingToken: string): Promise<void> {
    const repository = this.checkpointRepository;
    if (!repository) return;
    await repository
      .createQueryBuilder()
      .update(SorobanIndexerCheckpoint)
      .set({ leaseOwner: null, leaseExpiresAt: null })
      .where(
        "checkpoint_key = :checkpointKey AND lease_owner = :owner AND fencing_token = :fencingToken",
        {
          checkpointKey: this.checkpointId,
          owner: this.leaseOwner,
          fencingToken,
        }
      )
      .execute();
  }

  private async applyEventStateTransition(event: DecodedSorobanEvent): Promise<boolean> {
    const topic = event.topic.toLowerCase();

    if (topic === "create_escrow") {
      const invoiceId = this.extractInvoiceId(event);
      if (invoiceId && this.invoiceRepository) {
        const invoice = await this.invoiceRepository.findOne({ where: { id: invoiceId } });
        if (invoice && invoice.status === InvoiceStatus.DRAFT) {
          invoice.status = InvoiceStatus.PUBLISHED;
          await this.invoiceRepository.save(invoice);
        }
      }
    }

    if (topic === "fund_escrow" || topic === "fund") {
      const invoiceId = this.extractInvoiceId(event);
      if (invoiceId && this.invoiceRepository) {
        const invoice = await this.invoiceRepository.findOne({ where: { id: invoiceId } });
        if (invoice && invoice.status === InvoiceStatus.PUBLISHED) {
          invoice.status = InvoiceStatus.FUNDED;
          await this.invoiceRepository.save(invoice);
        }
      }
    }

    if (topic === "payment_recorded" || topic === "payment") {
      const invoiceId = this.extractInvoiceId(event);
      if (invoiceId && this.invoiceRepository) {
        const invoice = await this.invoiceRepository.findOne({ where: { id: invoiceId } });
        if (invoice && invoice.status === InvoiceStatus.FUNDED) {
          invoice.status = InvoiceStatus.SETTLED;
          await this.invoiceRepository.save(invoice);
        }
      }
    }

    if (topic === "settle_escrow" || topic === "settle") {
      const invoiceId = this.extractInvoiceId(event);
      if (invoiceId && this.invoiceRepository) {
        const invoice = await this.invoiceRepository.findOne({ where: { id: invoiceId } });
        if (invoice) {
          invoice.status = InvoiceStatus.SETTLED;
          await this.invoiceRepository.save(invoice);
        }
      }
    }

    if (topic === "investment_funded") {
      const investment = await this.findInvestmentForEvent(event);
      if (investment) {
        const data =
          event.data && typeof event.data === "object" && !Array.isArray(event.data)
            ? (event.data as Record<string, unknown>)
            : {};
        const memoType = data.memo_type ?? data.memoType;
        const memoValue = data.memo ?? data.memoValue ?? data.memo_value;
        if (!isInvestmentFundingMemo(memoType, memoValue, investment.invoiceId, investment.id)) {
          return false;
        }
        investment.status = InvestmentStatus.CONFIRMED;
        investment.transactionHash = event.txHash;
        investment.fundingBlock = String(event.ledger);
        investment.stellarMemoType = memoType as Investment["stellarMemoType"];
        investment.stellarMemo = memoValue as string;
        await this.investmentRepository?.save(investment);
      }
    }
    return true;
  }

  private extractSettlementProceeds(event: DecodedSorobanEvent): string {
    const data =
      event.data && typeof event.data === "object" && !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : {};
    const directProceeds =
      data.proceeds ??
      data.proceeds_amount ??
      data.proceedsAmount ??
      data.total_proceeds ??
      data.totalSettlementAmount;
    if (typeof directProceeds === "string" || typeof directProceeds === "number") {
      return String(directProceeds);
    }
    if (typeof directProceeds === "bigint") {
      return scaledBigIntToDecimalString(directProceeds / 1000n);
    }

    const proceedsStroops =
      data.proceeds_stroops ??
      data.proceedsStroops ??
      data.amount_stroops ??
      data.amountStroops ??
      data.amount;
    if (
      typeof proceedsStroops === "string" ||
      typeof proceedsStroops === "number" ||
      typeof proceedsStroops === "bigint"
    ) {
      const normalized = String(proceedsStroops);
      if (!/^\d+$/.test(normalized)) {
        throw new Error(`Settlement event ${event.id} contains invalid proceeds stroops.`);
      }
      return scaledBigIntToDecimalString(BigInt(normalized) / 1000n);
    }

    throw new Error(
      `Settlement event ${event.id} does not include proceeds in decimal units or stroops.`
    );
  }

  private async findInvestmentForEvent(event: DecodedSorobanEvent): Promise<Investment | null> {
    if (!this.investmentRepository) return null;

    const investmentId = this.extractInvestmentId(event);
    if (investmentId) {
      const byId = await this.investmentRepository.findOne({ where: { id: investmentId } });
      if (byId) return byId;
    }

    return null;
  }

  private extractInvoiceId(event: DecodedSorobanEvent): string | null {
    if (event.topics.length > 1 && typeof event.topics[1] === "string") {
      return event.topics[1];
    }
    if (event.data && typeof event.data === "object") {
      const dataObj = event.data as Record<string, unknown>;
      if ("invoice_id" in dataObj) {
        return String(dataObj.invoice_id);
      }
    }
    return null;
  }

  private extractInvestmentId(event: DecodedSorobanEvent): string | null {
    if (event.data && typeof event.data === "object") {
      const dataObj = event.data as Record<string, unknown>;
      const investmentId = dataObj.investment_id ?? dataObj.investmentId;
      if (investmentId !== undefined && investmentId !== null) {
        return String(investmentId);
      }
    }
    return null;
  }

  private async findLegacyCheckpoint(): Promise<{
    checkpointKey: string;
    ledgerSequence: number;
  } | null> {
    if (!this.checkpointRepository) {
      return null;
    }

    for (const contractId of this.contractIds) {
      if (contractId === this.checkpointId) continue;
      const legacyCheckpoint = await this.checkpointRepository.findOne({
        where: { checkpointKey: contractId },
      });
      if (legacyCheckpoint && legacyCheckpoint.ledgerSequence) {
        return {
          checkpointKey: contractId,
          ledgerSequence: Number(legacyCheckpoint.ledgerSequence),
        };
      }
    }

    return null;
  }

  public async resolveCheckpointDecision(): Promise<CheckpointResumeDecision> {
    const baseDecision = {
      checkpointKey: this.getCheckpointKey(),
      network: this.network,
      contractIds: [...this.normalizedContractIds],
      policy: this.newStreamBackfillPolicy,
    };

    if (this.checkpointRepository) {
      const checkpoint = await this.checkpointRepository.findOne({
        where: { checkpointKey: this.getCheckpointKey() },
      });
      if (checkpoint && checkpoint.ledgerSequence) {
        return {
          ...baseDecision,
          action: "resume_checkpoint",
          resumeLedger: Number(checkpoint.ledgerSequence),
          reason: "Resuming from existing canonical checkpoint.",
        };
      }

      const legacy = await this.findLegacyCheckpoint();
      if (legacy) {
        const isExpandedStream = this.normalizedContractIds.length > 1;
        if (!isExpandedStream || this.newStreamBackfillPolicy === "resume_from_legacy") {
          if (legacy.ledgerSequence > 0) {
            await this.checkpointRepository.save(
              this.checkpointRepository.create({
                checkpointKey: this.getCheckpointKey(),
                ledgerSequence: legacy.ledgerSequence.toString(),
              })
            );
          }

          const decision: CheckpointResumeDecision = {
            ...baseDecision,
            action: "migrated_legacy_checkpoint",
            resumeLedger: legacy.ledgerSequence,
            legacyCheckpointKey: legacy.checkpointKey,
            legacyLedger: legacy.ledgerSequence,
            reason: isExpandedStream
              ? "Migrated legacy checkpoint to canonical stream key per resume_from_legacy policy."
              : "Migrated legacy single-contract checkpoint to canonical stream key.",
          };

          this.logger.info("Migrated legacy Soroban indexer checkpoint", {
            ...decision,
          });
          return decision;
        }

        const decision: CheckpointResumeDecision = {
          ...baseDecision,
          action: "backfill_expanded_stream",
          resumeLedger: 0,
          legacyCheckpointKey: legacy.checkpointKey,
          legacyLedger: legacy.ledgerSequence,
          reason:
            "Legacy single-contract checkpoint detected for expanded contract set; starting from ledger 0 per backfill_from_genesis policy to preserve historical events for newly added contracts.",
        };

        this.logger.warn(
          "Legacy Soroban indexer checkpoint found for expanded contract set; backfilling from genesis",
          {
            ...decision,
          }
        );
        return decision;
      }
    }

    if (
      this.eventLogRepository &&
      (this.normalizedContractIds.length === 1 ||
        this.newStreamBackfillPolicy === "resume_from_legacy")
    ) {
      // Issue #755: Scope fallback recovery to processed logs belonging to
      // this indexer's configured contracts so unrelated streams or failed/
      // unprocessed event logs never advance the resume ledger past missed work.
      const latest = await this.eventLogRepository.findOne({
        where: {
          contractId: In(this.normalizedContractIds),
          processed: true,
        },
        order: { ledgerSequence: "DESC" },
      });
      if (latest && latest.ledgerSequence) {
        return {
          ...baseDecision,
          action: "resume_event_log",
          resumeLedger: Number(latest.ledgerSequence),
          reason: "Resuming from latest recorded event log ledger.",
        };
      }
    }

    return {
      ...baseDecision,
      action: "start_from_genesis",
      resumeLedger: 0,
      reason: "No existing checkpoint found; starting from genesis.",
    };
  }

  public async getLastIndexedLedger(): Promise<number> {
    if (this.lastIndexedLedger > 0) {
      return this.lastIndexedLedger;
    }

    if (this.lastResumeDecision) {
      return this.lastResumeDecision.resumeLedger;
    }

    const decision = await this.resolveCheckpointDecision();
    this.lastResumeDecision = decision;
    this.lastIndexedLedger = decision.resumeLedger;
    return this.lastIndexedLedger;
  }

  /**
   * Whether an operator has paused this backfill stream (#1013). Checked
   * fresh from the checkpoint row on every poll cycle (not cached), so a
   * pause set by any replica takes effect on the next cycle everywhere.
   */
  public async isPaused(): Promise<boolean> {
    const repository = this.checkpointRepository;
    if (!repository) return false;
    const row = await repository.findOne({ where: { checkpointKey: this.checkpointId } });
    return row?.pausedAt != null;
  }

  /**
   * Pauses this backfill stream. Safe to call at any time: it only ever
   * takes effect between poll cycles (see `start()`), never mid-batch, so
   * the checkpoint already committed for the in-flight cycle is retained.
   * Idempotent — pausing an already-paused stream just updates the actor
   * and reason, and does not throw.
   */
  public async pause(actorId: string, reason?: string | null): Promise<void> {
    await this.setPauseState(actorId, reason ?? null, "paused");
  }

  /**
   * Resumes this backfill stream. Idempotent — resuming an already-running
   * stream is a no-op (no audit row). Does not itself start a new worker;
   * the existing lease/fencing-token mechanism in
   * `acquireCheckpointLease()` already guarantees only one replica's poll
   * loop can hold the lease at a time, so clearing the pause flag cannot
   * create duplicate active workers.
   */
  public async resume(actorId: string, reason?: string | null): Promise<void> {
    await this.setPauseState(actorId, reason ?? null, "resumed");
  }

  private async setPauseState(
    actorId: string,
    reason: string | null,
    action: "paused" | "resumed"
  ): Promise<void> {
    const repository = this.checkpointRepository;
    if (!repository || !this.dataSource) {
      throw new Error("Indexer pause control requires a configured data source.");
    }
    const checkpointKey = this.checkpointId;

    await this.dataSource.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .insert()
        .into(SorobanIndexerCheckpoint)
        .values({
          checkpointKey,
          ledgerSequence: "0",
          leaseOwner: null,
          leaseExpiresAt: null,
          fencingToken: "0",
        })
        .orIgnore()
        .execute();

      const current = await manager.findOne(SorobanIndexerCheckpoint, {
        where: { checkpointKey },
      });
      const alreadyInState =
        action === "paused" ? current?.pausedAt != null : current?.pausedAt == null;
      if (alreadyInState) return;

      await manager.update(
        SorobanIndexerCheckpoint,
        { checkpointKey },
        action === "paused"
          ? { pausedAt: new Date(), pausedBy: actorId, pauseReason: reason }
          : { pausedAt: null, pausedBy: null, pauseReason: null }
      );
      await manager.save(
        IndexerControlAuditLog,
        manager.create(IndexerControlAuditLog, {
          checkpointKey,
          actorId,
          action,
          reason,
        })
      );
    });

    this.logger.info(`Soroban indexer backfill ${action}`, { checkpointKey, actorId, reason });
  }

  public start(intervalMs = 10000): void {
    if (this.intervalHandle) return;

    this.logger.info("Starting Soroban event indexer service", {
      contractIds: this.contractIds,
      intervalMs,
    });

    this.intervalHandle = setInterval(async () => {
      if (this.polling) return;
      this.polling = true;
      this.workerHealth?.recordRunning(this.workerHealthName);
      try {
        if (await this.isPaused()) {
          this.workerHealth?.recordSuccess(this.workerHealthName);
          return;
        }
        const events = await this.pollContractEvents();
        if (events.length > 0) {
          await this.ingestEvents(events);
        }
        this.workerHealth?.recordSuccess(this.workerHealthName);
      } catch (err) {
        this.workerHealth?.recordError(this.workerHealthName, err);
        this.logger.error("Error in Soroban event indexer poll cycle", { err });
      } finally {
        this.polling = false;
      }
    }, intervalMs);
  }

  public stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
      this.logger.info("Stopped Soroban event indexer service");
    }
  }
}

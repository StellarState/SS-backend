import type { DecodedSorobanEvent } from "../types/soroban.types";
import type { AppLogger } from "../observability/logger";
import { logger as globalLogger } from "../observability/logger";

/**
 * Fan-out registry for the read-model projections that are derived from
 * on-chain events (creator key config, contract ACL, curve migrations, atomic
 * swaps).
 *
 * Handlers declare the event topics they care about; the registry is mounted
 * on `EventIndexerService` so every polled event reaches the right projection
 * without the indexer knowing about any specific contract.
 */
export interface ContractEventHandler {
  /** Stable identifier used to persist this handler's projection progress. */
  id?: string;
  /** Lower-case event topic names this handler consumes, e.g. `acl_updated`. */
  topics(): string[];
  handle(event: DecodedSorobanEvent): Promise<void>;
}

export type ContractEventHandlerStatus = "completed" | "retryable" | "dead_letter";

export interface ContractEventHandlerOutcome {
  handlerId: string;
  status: ContractEventHandlerStatus;
  error?: unknown;
}

export interface ContractEventDispatchResult {
  outcomes: ContractEventHandlerOutcome[];
  completedCount: number;
  retryableCount: number;
  deadLetterCount: number;
}

export interface ContractEventDispatchOptions {
  completedHandlerIds?: Iterable<string>;
  deadLetterHandlerIds?: Iterable<string>;
  onHandlerSuccess?: (handlerId: string) => Promise<void>;
  onHandlerFailure?: (
    handlerId: string,
    error: unknown
  ) => Promise<"retryable" | "dead_letter">;
}

/** Normalises `ACLUpdated`, `acl_updated`, `acl-updated` to `acl_updated`. */
export function normalizeTopic(topic: string): string {
  return (
    topic
      .trim()
      // Ends an acronym before the next word: `ACLUpdated` -> `ACL_Updated`.
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
      // Splits CamelCase words: `VoteCast` -> `Vote_Cast`.
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/[-\s]+/g, "_")
      .toLowerCase()
  );
}

export interface ContractEventBusDependencies {
  handlers?: ContractEventHandler[];
  logger?: AppLogger;
}

export class ContractEventBus {
  private readonly handlersByTopic = new Map<string, ContractEventHandler[]>();
  private readonly handlerIds = new WeakMap<ContractEventHandler, string>();
  private readonly idCounts = new Map<string, number>();
  private readonly logger: AppLogger;

  constructor({ handlers = [], logger = globalLogger }: ContractEventBusDependencies = {}) {
    this.logger = logger;
    for (const handler of handlers) {
      this.register(handler);
    }
  }

  register(handler: ContractEventHandler): void {
    if (this.handlerIds.has(handler)) return;
    const baseId = handler.id?.trim() || handler.constructor?.name || "anonymous";
    const occurrence = (this.idCounts.get(baseId) ?? 0) + 1;
    this.idCounts.set(baseId, occurrence);
    const handlerId = occurrence === 1 ? baseId : `${baseId}#${occurrence}`;
    if (handlerId.length > 128) {
      throw new Error(`Contract event handler id exceeds 128 characters: ${handlerId}`);
    }
    this.handlerIds.set(handler, handlerId);

    for (const topic of handler.topics()) {
      const key = normalizeTopic(topic);
      const existing = this.handlersByTopic.get(key) ?? [];
      // Equivalent spellings share a key; subscribe the handler only once.
      if (existing.includes(handler)) continue;
      existing.push(handler);
      this.handlersByTopic.set(key, existing);
    }
  }

  handlersFor(topic: string): ContractEventHandler[] {
    return this.handlersByTopic.get(normalizeTopic(topic)) ?? [];
  }

  handlerIdsFor(topic: string): string[] {
    return this.handlersFor(topic).map((handler) => {
      const handlerId = this.handlerIds.get(handler);
      if (!handlerId) throw new Error("Contract event handler was not registered with this bus.");
      return handlerId;
    });
  }

  /**
   * Dispatches one event to every handler subscribed to its topic. A failing
   * handler is logged and skipped so one bad projection cannot block the rest
   * of the pipeline.
   *
   * @returns number of handlers that completed successfully
   */
  async dispatch(event: DecodedSorobanEvent): Promise<number> {
    const result = await this.dispatchWithOutcomes(event);
    return result.completedCount;
  }

  async dispatchWithOutcomes(
    event: DecodedSorobanEvent,
    options: ContractEventDispatchOptions = {}
  ): Promise<ContractEventDispatchResult> {
    const handlers = this.handlersFor(event.topic);
    const completedHandlerIds = new Set(options.completedHandlerIds ?? []);
    const deadLetterHandlerIds = new Set(options.deadLetterHandlerIds ?? []);
    const outcomes: ContractEventHandlerOutcome[] = [];

    for (const handler of handlers) {
      const handlerId = this.handlerIds.get(handler);
      if (!handlerId) throw new Error("Contract event handler was not registered with this bus.");
      if (completedHandlerIds.has(handlerId)) {
        outcomes.push({ handlerId, status: "completed" });
        continue;
      }
      if (deadLetterHandlerIds.has(handlerId)) {
        outcomes.push({ handlerId, status: "dead_letter" });
        continue;
      }

      try {
        await handler.handle(event);
      } catch (err) {
        this.logger.error("Contract event handler failed", {
          err,
          topic: event.topic,
          txHash: event.txHash,
          handler: handlerId,
        });
        const status = options.onHandlerFailure
          ? await options.onHandlerFailure(handlerId, err)
          : "retryable";
        outcomes.push({ handlerId, status, error: err });
        continue;
      }
      await options.onHandlerSuccess?.(handlerId);
      outcomes.push({ handlerId, status: "completed" });
    }

    return {
      outcomes,
      completedCount: outcomes.filter(({ status }) => status === "completed").length,
      retryableCount: outcomes.filter(({ status }) => status === "retryable").length,
      deadLetterCount: outcomes.filter(({ status }) => status === "dead_letter").length,
    };
  }
}

export function createContractEventBus(deps: ContractEventBusDependencies = {}): ContractEventBus {
  return new ContractEventBus(deps);
}

export interface EventFieldReadOptions {
  /** Position in the event data vector; null declares that a field is not in the array layout. */
  arrayIndex?: number | null;
  /** Position in event topics to use when the data field is absent. */
  topicIndex?: number;
}

/**
 * Reads a string field from the decoded event data, falling back to the
 * positional topic list. Contract events carry their arguments either in the
 * data `ScVal` map or as indexed topics, depending on the contract version.
 */
export function readEventString(
  event: DecodedSorobanEvent,
  keys: string[],
  options: EventFieldReadOptions = {}
): string | null {
  const data = event.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" || typeof value === "bigint") return String(value);
    }
  }

  if (Array.isArray(data)) {
    if (options.arrayIndex === undefined) {
      throw new Error(
        `Array-form event data for ${event.topic} requires an explicit positional index.`
      );
    }
    if (options.arrayIndex === null) {
      if (options.topicIndex === undefined) return null;
    } else {
      if (!Number.isSafeInteger(options.arrayIndex) || options.arrayIndex < 0) {
        throw new RangeError(`Invalid array position ${options.arrayIndex} for ${event.topic}.`);
      }
      if (options.arrayIndex >= data.length) {
        throw new RangeError(
          `Array-form event data for ${event.topic} is missing position ${options.arrayIndex}.`
        );
      }

      const value = data[options.arrayIndex];
      if (typeof value === "string") {
        if (value.trim()) return value.trim();
      }
      if (typeof value === "number" || typeof value === "bigint") return String(value);
      if (value !== null && value !== undefined && typeof value !== "string") return null;
    }
  }

  if (options.topicIndex !== undefined) {
    const value = event.topics[options.topicIndex];
    if (typeof value === "string" && value.trim()) return value.trim();
  }

  return null;
}

/** Reads a decimal-ish numeric field (stroops, amounts, bps) from event data. */
export function readEventNumber(
  event: DecodedSorobanEvent,
  keys: string[],
  options: Pick<EventFieldReadOptions, "arrayIndex"> = {}
): number | null {
  const data = event.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    for (const key of keys) {
      const value = toFiniteNumber(record[key]);
      if (value !== null) return value;
    }
  }
  if (Array.isArray(data)) {
    const index = options.arrayIndex;
    if (index === undefined) {
      throw new Error(
        `Array-form event data for ${event.topic} requires an explicit numeric position.`
      );
    }
    if (index === null) return null;
    if (!Number.isSafeInteger(index) || index < 0 || index >= data.length) {
      throw new RangeError(`Array-form event data for ${event.topic} is missing position ${index}.`);
    }
    return toFiniteNumber(data[index]);
  }
  return null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

/** Reads a list of function names from event data (ACL permitted functions). */
export function readEventStringList(event: DecodedSorobanEvent, keys: string[]): string[] {
  const data = event.data;
  if (Array.isArray(data)) {
    const strings = data.filter((v): v is string => typeof v === "string");
    if (strings.length > 0) return strings;
  }

  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    for (const key of keys) {
      const value = record[key];
      if (Array.isArray(value)) {
        return value
          .filter((v): v is string => typeof v === "string")
          .map((v) => v.trim())
          .filter(Boolean);
      }
      if (value instanceof Set) {
        return [...value].filter((v): v is string => typeof v === "string");
      }
    }
  }
  return [];
}

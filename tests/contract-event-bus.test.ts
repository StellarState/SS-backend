import crypto from "node:crypto";

import { EventIndexerService } from "../src/services/stellar/event-indexer.service";
import {
  ContractEventBus,
  normalizeTopic,
  readEventNumber,
  readEventString,
  readEventStringList,
  type ContractEventHandler,
} from "../src/services/contract-event-bus.service";
import type { DecodedSorobanEvent } from "../src/types/soroban.types";

function makeEvent(overrides: Partial<DecodedSorobanEvent> = {}): DecodedSorobanEvent {
  return {
    id: `evt-${crypto.randomUUID()}`,
    contractId: "C",
    ledger: 10,
    ledgerClosedAt: "2026-01-01T00:00:00.000Z",
    txHash: "f".repeat(64),
    topic: "acl_updated",
    topics: [],
    data: null,
    inSuccessfulContractCall: true,
    ...overrides,
  };
}

describe("contract event bus", () => {
  it.each([
    ["ACLUpdated", "acl_updated"],
    ["AclUpdated", "acl_updated"],
    ["acl-updated", "acl_updated"],
    ["acl_updated", "acl_updated"],
    ["ACL_UPDATED", "acl_updated"],
    ["ExtensionVoteCast", "extension_vote_cast"],
    ["extensionVoteCast", "extension_vote_cast"],
    ["KeyACLUpdated", "key_acl_updated"],
    ["SwapV2Executed", "swap_v2_executed"],
    ["  Curve Migration Proposed ", "curve_migration_proposed"],
    ["mergeproposed", "mergeproposed"],
  ])("normalises %s to %s", (topic, expected) => {
    expect(normalizeTopic(topic)).toBe(expected);
  });

  it.each([
    ["ACLUpdated", 1],
    ["acl_updated", 1],
    ["acl-updated", 1],
    ["aclupdated", 0],
    ["ACLRemoved", 0],
  ])("dispatches %s to %i handler(s)", async (topic, expected) => {
    const handle = jest.fn().mockResolvedValue(undefined);
    const bus = new ContractEventBus({
      handlers: [{ topics: () => ["acl_updated"], handle }],
    });

    expect(await bus.dispatch(makeEvent({ topic }))).toBe(expected);
    expect(handle).toHaveBeenCalledTimes(expected);
  });

  it("runs a handler once when it registers equivalent spellings", async () => {
    const handle = jest.fn().mockResolvedValue(undefined);
    const bus = new ContractEventBus({
      handlers: [{ topics: () => ["acl_updated", "ACLUpdated", "acl-updated"], handle }],
    });

    expect(await bus.dispatch(makeEvent({ topic: "AclUpdated" }))).toBe(1);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("routes an event to the handlers subscribed to its topic", async () => {
    const seen: string[] = [];
    const bus = new ContractEventBus({
      handlers: [
        { topics: () => ["acl_updated"], handle: async () => void seen.push("acl") },
        { topics: () => ["curve_migration_executed"], handle: async () => void seen.push("curve") },
      ],
    });

    expect(await bus.dispatch(makeEvent({ topic: "acl_updated" }))).toBe(1);
    expect(seen).toEqual(["acl"]);

    expect(await bus.dispatch(makeEvent({ topic: "unrelated" }))).toBe(0);
  });

  it("isolates handler failures", async () => {
    const seen: string[] = [];
    const bus = new ContractEventBus({
      handlers: [
        {
          topics: () => ["acl_updated"],
          handle: async () => {
            throw new Error("boom");
          },
        },
        { topics: () => ["acl_updated"], handle: async () => void seen.push("survivor") },
      ],
    });

    expect(await bus.dispatch(makeEvent({ topic: "acl_updated" }))).toBe(1);
    expect(seen).toEqual(["survivor"]);
  });
});

describe("event indexer integration", () => {
  function makeDurableStores() {
    const eventLogs = new Map<string, Record<string, unknown>>();
    const projectionStates = new Map<string, any>();
    const rowKey = (contractId: string, eventId: string) => `${contractId}:${eventId}`;
    const projectionKey = (contractId: string, eventId: string, handlerId: string) =>
      `${contractId}:${eventId}:${handlerId}`;

    return {
      eventLogRepository: {
        create: jest.fn((row) => row),
        save: jest.fn(async (row) => {
          eventLogs.set(rowKey(row.contractId, row.eventId), row);
          return row;
        }),
        findOne: jest.fn(
          async ({ where }) => eventLogs.get(rowKey(where.contractId, where.eventId)) ?? null
        ),
        update: jest.fn(async (where, changes) => {
          const key = rowKey(where.contractId, where.eventId);
          const row = eventLogs.get(key);
          if (row) eventLogs.set(key, { ...row, ...changes });
          return { affected: row ? 1 : 0 };
        }),
        eventLogs,
      },
      projectionStateRepository: {
        create: jest.fn((row) => row),
        save: jest.fn(async (row) => {
          projectionStates.set(projectionKey(row.contractId, row.eventId, row.handlerId), row);
          return row;
        }),
        findOne: jest.fn(
          async ({ where }) =>
            projectionStates.get(
              projectionKey(where.contractId, where.eventId, where.handlerId)
            ) ?? null
        ),
        find: jest.fn(async ({ where }) =>
          where
            .map(({ contractId, eventId, handlerId }) =>
              projectionStates.get(projectionKey(contractId, eventId, handlerId))
            )
            .filter(Boolean)
        ),
        projectionStates,
      },
    };
  }

  it("dispatches ingested events to the registered projections", async () => {
    const seen: string[] = [];
    const handler: ContractEventHandler = {
      topics: () => ["atomic_swap_executed"],
      handle: async (event) => void seen.push(event.topic),
    };
    const bus = new ContractEventBus({ handlers: [handler] });
    const indexer = new EventIndexerService({ contractIds: ["C"], eventBus: bus });

    expect(await indexer.ingestEvents([makeEvent({ topic: "atomic_swap_executed" })])).toBe(1);
    expect(seen).toEqual(["atomic_swap_executed"]);
  });

  it("still ingests when no bus is configured", async () => {
    const indexer = new EventIndexerService({ contractIds: ["C"] });
    expect(await indexer.ingestEvents([makeEvent()])).toBe(1);
  });

  it("retries only the failed handler after restart and completes the event", async () => {
    const stores = makeDurableStores();
    const seen: string[] = [];
    let failedAttempts = 0;
    const handlers: ContractEventHandler[] = [
      {
        id: "projection-a",
        topics: () => ["acl_updated"],
        handle: async () => void seen.push("a"),
      },
      {
        id: "projection-b",
        topics: () => ["acl_updated"],
        handle: async () => {
          failedAttempts++;
          if (failedAttempts === 1) throw new Error("temporary failure");
          seen.push("b");
        },
      },
    ];
    const event = makeEvent({ id: "restart-event" });
    const first = new EventIndexerService({
      contractIds: ["C"],
      eventBus: new ContractEventBus({ handlers }),
      eventLogRepository: stores.eventLogRepository as any,
      projectionStateRepository: stores.projectionStateRepository as any,
    });

    await expect(first.ingestEvents([event])).rejects.toThrow("retryable projection failures");
    expect(seen).toEqual(["a"]);
    expect(stores.projectionStates.get("C:restart-event:projection-b")).toEqual(
      expect.objectContaining({ status: "pending", attempts: 1 })
    );

    const restarted = new EventIndexerService({
      contractIds: ["C"],
      eventBus: new ContractEventBus({ handlers }),
      eventLogRepository: stores.eventLogRepository as any,
      projectionStateRepository: stores.projectionStateRepository as any,
    });
    expect(await restarted.ingestEvents([event])).toBe(1);
    expect(seen).toEqual(["a", "b"]);
    expect(stores.eventLogs.get("C:restart-event")).toEqual(
      expect.objectContaining({ processed: true, completionStatus: "complete" })
    );
  });

  it("retains permanent handler failures as inspectable dead letters", async () => {
    const stores = makeDurableStores();
    const handler: ContractEventHandler = {
      id: "projection-permanent",
      topics: () => ["acl_updated"],
      handle: async () => {
        throw new Error("permanent failure");
      },
    };
    const indexer = new EventIndexerService({
      contractIds: ["C"],
      eventBus: new ContractEventBus({ handlers: [handler] }),
      eventLogRepository: stores.eventLogRepository as any,
      projectionStateRepository: stores.projectionStateRepository as any,
      maxProjectionAttempts: 1,
    });

    expect(await indexer.ingestEvents([makeEvent({ id: "dead-letter-event" })])).toBe(0);
    expect(stores.projectionStates.get("C:dead-letter-event:projection-permanent")).toEqual(
      expect.objectContaining({
        status: "dead_letter",
        attempts: 1,
        lastError: "Error: permanent failure",
      })
    );
    expect(stores.eventLogs.get("C:dead-letter-event")).toEqual(
      expect.objectContaining({ processed: false, completionStatus: "dead_letter" })
    );
  });
});

describe("event payload readers", () => {
  it("reads strings from data or indexed topics", () => {
    expect(
      readEventString(makeEvent({ data: { contract_address: "CABC" } }), ["contract_address"])
    ).toBe("CABC");
    expect(
      readEventString(makeEvent({ topics: ["acl_updated", "CTOPIC"] }), ["key_id"], {
        topicIndex: 1,
      })
    ).toBe("CTOPIC");
    expect(readEventString(makeEvent(), ["key_id"], { topicIndex: 1 })).toBeNull();
  });

  it("uses only declared positions for array-form event fields", () => {
    const event = makeEvent({ data: ["G_WALLET", "invoice-42"] });

    expect(readEventString(event, ["wallet"], { arrayIndex: 0 })).toBe("G_WALLET");
    expect(readEventString(event, ["invoice_id"], { arrayIndex: 1 })).toBe("invoice-42");
    expect(() => readEventString(event, ["wallet"])).toThrow(/explicit positional index/);
    expect(() => readEventString(event, ["invoice_id"], { arrayIndex: 2 })).toThrow(
      /missing position 2/
    );
  });

  it("does not use a topic value when an explicitly declared array position is short", () => {
    const event = makeEvent({
      data: ["G_WALLET"],
      topics: ["acl_updated", "TOPIC_VALUE"],
    });

    expect(() =>
      readEventString(event, ["invoice_id"], { arrayIndex: 1, topicIndex: 1 })
    ).toThrow(/missing position 1/);
  });

  it("reads numbers across representations", () => {
    expect(readEventNumber(makeEvent({ data: { fee: "12" } }), ["fee"])).toBe(12);
    expect(readEventNumber(makeEvent({ data: { fee: 7n } }), ["fee"])).toBe(7);
    expect(readEventNumber(makeEvent(), ["fee"])).toBeNull();
  });

  it("reads function lists from arrays and json", () => {
    expect(readEventStringList(makeEvent({ data: ["a", "b"] }), ["functions"])).toEqual(["a", "b"]);
    expect(
      readEventStringList(makeEvent({ data: { permitted_functions: ["settle"] } }), [
        "permitted_functions",
      ])
    ).toEqual(["settle"]);
    expect(readEventStringList(makeEvent(), ["functions"])).toEqual([]);
  });
});

import { Keypair } from "@stellar/stellar-sdk";
import {
  InMemoryRoyaltySplitSnapshotStore,
  RoyaltySplitDistributionService,
  buildValidatedRoyaltySplitSnapshot,
  type RoyaltyDistributionContractSubmitter,
} from "../../src/services/royalty-split-validator.service";
import { PaymentDistributorContractService } from "../../src/services/stellar/payment-distributor-contract.service";

const ADDR_A = Keypair.random().publicKey();
const ADDR_B = Keypair.random().publicKey();
const ADDR_C = Keypair.random().publicKey();
const FEE_ADDR = Keypair.random().publicKey();
const CONTRACT_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

describe("On-chain royalty split validation before distribution (#897)", () => {
  describe("buildValidatedRoyaltySplitSnapshot boundary checks", () => {
    it("allocates exact stroops with zero rounding loss and produces an immutable hashed snapshot", () => {
      // Odd total (1000 stroops) with 2.5% fee (25 stroops) -> 975 distributable across 3 recipients
      const snapshot = buildValidatedRoyaltySplitSnapshot({
        distributionId: "dist-1",
        invoiceId: "inv-1",
        totalAmountStroops: 1000n,
        feeRecipient: FEE_ADDR,
        feeBps: 250,
        splits: [
          { address: ADDR_A, fraction: "0.3333" },
          { address: ADDR_B, fraction: "0.3333" },
          { address: ADDR_C, fraction: "0.3334" },
        ],
      });

      expect(snapshot.recipientCount).toBe(3);
      expect(snapshot.feeStroops).toBe("25");
      expect(snapshot.distributableStroops).toBe("975");

      const sumRecipients = snapshot.allocations.reduce(
        (acc, a) => acc + BigInt(a.amountStroops),
        0n
      );
      expect(sumRecipients + BigInt(snapshot.feeStroops)).toBe(1000n);
      expect(snapshot.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.allocations)).toBe(true);
    });

    it("rejects splits whose sum exceeds 1 or omits recipients (< 1)", () => {
      expect(() =>
        buildValidatedRoyaltySplitSnapshot({
          distributionId: "dist-over",
          invoiceId: "inv-1",
          totalAmountStroops: 10_000n,
          feeRecipient: FEE_ADDR,
          feeBps: 0,
          splits: [
            { address: ADDR_A, fraction: "0.6" },
            { address: ADDR_B, fraction: "0.5" },
          ],
        })
      ).toThrow(/must sum to exactly 1\.0000/);

      expect(() =>
        buildValidatedRoyaltySplitSnapshot({
          distributionId: "dist-under",
          invoiceId: "inv-1",
          totalAmountStroops: 10_000n,
          feeRecipient: FEE_ADDR,
          feeBps: 0,
          splits: [
            { address: ADDR_A, fraction: "0.5" },
            { address: ADDR_B, fraction: "0.4999" },
          ],
        })
      ).toThrow(/must sum to exactly 1\.0000/);
    });

    it("rejects non-finite, negative, zero, and over-precision split fractions", () => {
      const badFractions: Array<number | string> = [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        0,
        -0.5,
        "0.12345", // 5 decimals > 4 decimal basis-point limit
        1e-5, // over-precision scientific notation
        "abc",
      ];

      for (const bad of badFractions) {
        expect(() =>
          buildValidatedRoyaltySplitSnapshot({
            distributionId: "dist-bad",
            invoiceId: "inv-1",
            totalAmountStroops: 10_000n,
            feeRecipient: FEE_ADDR,
            feeBps: 0,
            splits: [{ address: ADDR_A, fraction: bad }],
          })
        ).toThrow();
      }
    });

    it("rejects empty recipients, duplicate addresses, invalid Stellar addresses, and exceeding maxRecipients", () => {
      expect(() =>
        buildValidatedRoyaltySplitSnapshot({
          distributionId: "dist-empty",
          invoiceId: "inv-1",
          totalAmountStroops: 10_000n,
          feeRecipient: FEE_ADDR,
          feeBps: 0,
          splits: [],
        })
      ).toThrow(/At least one royalty recipient/);

      expect(() =>
        buildValidatedRoyaltySplitSnapshot({
          distributionId: "dist-dup",
          invoiceId: "inv-1",
          totalAmountStroops: 10_000n,
          feeRecipient: FEE_ADDR,
          feeBps: 0,
          splits: [
            { address: ADDR_A, fraction: "0.5" },
            { address: ADDR_A, fraction: "0.5" },
          ],
        })
      ).toThrow(/Duplicate royalty recipient/);

      expect(() =>
        buildValidatedRoyaltySplitSnapshot({
          distributionId: "dist-invalid-addr",
          invoiceId: "inv-1",
          totalAmountStroops: 10_000n,
          feeRecipient: FEE_ADDR,
          feeBps: 0,
          splits: [{ address: "NOT_A_STELLAR_KEY", fraction: "1" }],
        })
      ).toThrow(/invalid Stellar recipient/);

      expect(() =>
        buildValidatedRoyaltySplitSnapshot({
          distributionId: "dist-too-many",
          invoiceId: "inv-1",
          totalAmountStroops: 10_000n,
          feeRecipient: FEE_ADDR,
          feeBps: 0,
          maxRecipients: 2,
          splits: [
            { address: ADDR_A, fraction: "0.34" },
            { address: ADDR_B, fraction: "0.33" },
            { address: ADDR_C, fraction: "0.33" },
          ],
        })
      ).toThrow(/exceeds maximum allowed/);
    });
  });

  describe("RoyaltySplitDistributionService & PaymentDistributorContractService integration", () => {
    it("prevents invalid splits from reaching the contract or writing any snapshot (zero side effects)", async () => {
      const store = new InMemoryRoyaltySplitSnapshotStore();
      const distributePayouts = jest.fn();
      const submitter: RoyaltyDistributionContractSubmitter = { distributePayouts };
      const service = new RoyaltySplitDistributionService(store, submitter);

      await expect(
        service.distributeWithValidation({
          distributionId: "dist-invalid-1",
          invoiceId: "inv-1",
          totalAmountStroops: 50_000n,
          feeRecipient: FEE_ADDR,
          feeBps: 100,
          splits: [
            { address: ADDR_A, fraction: "0.7" },
            { address: ADDR_B, fraction: "0.4" },
          ],
        })
      ).rejects.toThrow(/must sum to exactly 1\.0000/);

      expect(distributePayouts).not.toHaveBeenCalled();
      expect(await store.findByDistributionId("dist-invalid-1")).toBeNull();
    });

    it("persists immutable snapshot, submits validated legs to contract, and reconciles DB and contract totals", async () => {
      const store = new InMemoryRoyaltySplitSnapshotStore();
      const distributePayouts = jest.fn().mockResolvedValue({
        transactionHash: "tx-royalty-123",
        ledger: 42_000,
      });
      const service = new RoyaltySplitDistributionService(store, { distributePayouts });

      const record = await service.distributeWithValidation({
        distributionId: "dist-valid-1",
        invoiceId: "inv-42",
        totalAmountStroops: 100_000_000n,
        feeRecipient: FEE_ADDR,
        feeBps: 200, // 2% = 2,000,000 stroops
        splits: [
          { address: ADDR_A, fraction: "0.75" },
          { address: ADDR_B, fraction: "0.25" },
        ],
      });

      expect(distributePayouts).toHaveBeenCalledTimes(1);
      expect(distributePayouts).toHaveBeenCalledWith({
        invoiceId: "inv-42",
        recipients: [
          { address: ADDR_A, amountStroops: 73_500_000n },
          { address: ADDR_B, amountStroops: 24_500_000n },
        ],
        totalAmountStroops: 100_000_000n,
        feeRecipient: FEE_ADDR,
        feeBps: 200,
      });

      expect(record.transactionHash).toBe("tx-royalty-123");
      expect(record.ledger).toBe(42_000);
      expect(record.reconciled).toBe(true);
      expect(record.contractTotalStroops).toBe("100000000");

      // Reconciliation check confirms zero delta between DB snapshot and on-chain total
      const reconciliation = await service.reconcileSnapshot(
        record.snapshot.snapshotId,
        100_000_000n
      );
      expect(reconciliation.reconciled).toBe(true);
      expect(reconciliation.deltaStroops).toBe("0");

      // Snapshot immutability: attempting to overwrite same distributionId is rejected
      await expect(store.saveImmutable(record.snapshot)).rejects.toThrow(/immutable/i);
    });

    it("wires validation directly into PaymentDistributorContractService before RPC/signing runs", async () => {
      const store = new InMemoryRoyaltySplitSnapshotStore();
      // Even without RPC configured, invalid splits fail immediately at validation before RPC checks
      const distributor = new PaymentDistributorContractService(CONTRACT_ID);

      await expect(
        distributor.distributeValidatedRoyaltySplits(
          {
            distributionId: "dist-contract-invalid",
            invoiceId: "inv-99",
            totalAmountStroops: 10_000n,
            feeRecipient: FEE_ADDR,
            feeBps: 0,
            splits: [{ address: ADDR_A, fraction: "0.5" }],
          },
          store
        )
      ).rejects.toThrow(/must sum to exactly 1\.0000/);

      expect(await store.findByDistributionId("dist-contract-invalid")).toBeNull();
    });
  });
});

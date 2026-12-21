import {
  assertContractMethod,
  ContractAbiDriftService,
  normaliseSpecTypeName,
  setActiveAbiVerifier,
  type DeployedMethod,
} from "../../src/services/stellar/contract-abi-drift.service";
import { getContractAbiConfig } from "../../src/config/contract-abi";
import type { AppLogger } from "../../src/observability/logger";

const silent: AppLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silent,
};

const ESCROW = "CESCROW";

function service(deployed: DeployedMethod[] | Error) {
  return new ContractAbiDriftService({
    contracts: [
      {
        label: "escrow",
        contractId: ESCROW,
        methods: [
          { name: "create_escrow", inputs: ["symbol", "address", "i128"] },
          { name: "settle_escrow" },
          { name: "optional_view", required: false },
        ],
      },
    ],
    fetchInterface: async () => {
      if (deployed instanceof Error) throw deployed;
      return deployed;
    },
    logger: silent,
  });
}

const HEALTHY: DeployedMethod[] = [
  { name: "create_escrow", inputs: ["symbol", "address", "i128"] },
  { name: "settle_escrow", inputs: ["symbol"] },
  { name: "optional_view", inputs: [] },
  { name: "extra_method", inputs: [] },
];

function code(fn: () => void): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("ContractAbiDriftService (#889)", () => {
  afterEach(() => setActiveAbiVerifier(null));

  it("passes a healthy contract and allows declared methods", async () => {
    const svc = service(HEALTHY);
    const [report] = await svc.verifyAll();
    expect(report.status).toBe("healthy");
    expect(report.blocked).toEqual([]);
    expect(code(() => svc.assertMethodAvailable(ESCROW, "create_escrow"))).toBeUndefined();
  });

  it("fails closed before the first verification", () => {
    const svc = service(HEALTHY);
    expect(code(() => svc.assertMethodAvailable(ESCROW, "settle_escrow"))).toBe(
      "CONTRACT_ABI_DRIFT"
    );
  });

  it("blocks missing or renamed required methods only", async () => {
    const svc = service([
      { name: "create_escrow", inputs: ["symbol", "address", "i128"] },
      { name: "settle_escrow_v2", inputs: ["symbol"] },
    ]);
    const [report] = await svc.verifyAll();
    expect(report.status).toBe("drifted");
    expect(report.missing).toEqual(["settle_escrow", "optional_view"]);
    expect(report.blocked).toEqual(["settle_escrow"]);
    expect(code(() => svc.assertMethodAvailable(ESCROW, "settle_escrow"))).toBe(
      "CONTRACT_ABI_DRIFT"
    );
    expect(code(() => svc.assertMethodAvailable(ESCROW, "create_escrow"))).toBeUndefined();
  });

  it("blocks a method whose argument types changed", async () => {
    const svc = service([
      { name: "create_escrow", inputs: ["symbol", "address", "u64"] },
      { name: "settle_escrow", inputs: ["symbol"] },
      { name: "optional_view", inputs: [] },
    ]);
    const [report] = await svc.verifyAll();
    expect(report.typeMismatches).toEqual([
      {
        method: "create_escrow",
        expected: ["symbol", "address", "i128"],
        actual: ["symbol", "address", "u64"],
      },
    ]);
    expect(code(() => svc.assertMethodAvailable(ESCROW, "create_escrow"))).toBe(
      "CONTRACT_ABI_DRIFT"
    );
  });

  it("blocks undeclared methods on configured contracts and ignores unconfigured ones", async () => {
    const svc = service(HEALTHY);
    await svc.verifyAll();
    expect(code(() => svc.assertMethodAvailable(ESCROW, "extra_method"))).toBe(
      "CONTRACT_ABI_DRIFT"
    );
    expect(code(() => svc.assertMethodAvailable("COTHER", "anything"))).toBeUndefined();
  });

  it("treats an unreadable interface as unverified and recovers on the next check", async () => {
    let deployed: DeployedMethod[] | Error = new Error("rpc down");
    const svc = new ContractAbiDriftService({
      contracts: [{ label: "escrow", contractId: ESCROW, methods: [{ name: "settle_escrow" }] }],
      fetchInterface: async () => {
        if (deployed instanceof Error) throw deployed;
        return deployed;
      },
      logger: silent,
    });
    const [failed] = await svc.verifyAll();
    expect(failed.status).toBe("unverified");
    expect(failed.error).toBe("rpc down");
    deployed = [{ name: "settle_escrow", inputs: [] }];
    await svc.verifyAll();
    expect(code(() => svc.assertMethodAvailable(ESCROW, "settle_escrow"))).toBeUndefined();
  });

  it("a hung interface read times out and stays fail-closed", async () => {
    const svc = new ContractAbiDriftService({
      contracts: [{ label: "escrow", contractId: ESCROW, methods: [{ name: "settle_escrow" }] }],
      fetchInterface: () => new Promise(() => undefined),
      logger: silent,
      timeoutMs: 20,
    });
    const [report] = await svc.verifyAll();
    expect(report.status).toBe("unverified");
    expect(report.error).toMatch(/timed out/);
    expect(code(() => svc.assertMethodAvailable(ESCROW, "settle_escrow"))).toBe(
      "CONTRACT_ABI_DRIFT"
    );
  });

  it("assertContractMethod is a no-op without an active verifier and enforces with one", async () => {
    expect(assertContractMethod(ESCROW, "settle_escrow")).toBe("settle_escrow");
    setActiveAbiVerifier(service(HEALTHY));
    expect(code(() => assertContractMethod(ESCROW, "settle_escrow"))).toBe("CONTRACT_ABI_DRIFT");
  });

  it("normalises spec type names", () => {
    expect(normaliseSpecTypeName("scSpecTypeI128")).toBe("i128");
    expect(normaliseSpecTypeName("scSpecTypeAddress")).toBe("address");
  });
});

describe("getContractAbiConfig (#889)", () => {
  it("builds expectations for configured contracts with overrides", () => {
    const cfg = getContractAbiConfig(
      { escrowContractId: ESCROW, paymentDistributorContractId: undefined },
      {
        SOROBAN_EXPECTED_ABI: JSON.stringify({
          escrow: [{ name: "settle_escrow", inputs: ["symbol"] }],
        }),
      }
    );
    expect(cfg.enabled).toBe(true);
    expect(cfg.contracts).toEqual([
      {
        label: "escrow",
        contractId: ESCROW,
        methods: [{ name: "settle_escrow", inputs: ["symbol"] }],
      },
    ]);
  });

  it("rejects malformed configuration", () => {
    expect(() =>
      getContractAbiConfig({ escrowContractId: ESCROW }, { SOROBAN_EXPECTED_ABI: "{bad" })
    ).toThrow(/valid JSON/);
    expect(() =>
      getContractAbiConfig(
        { escrowContractId: ESCROW },
        { SOROBAN_EXPECTED_ABI: JSON.stringify({ escrow: [{ inputs: [] }] }) }
      )
    ).toThrow(/invalid method list/);
    expect(
      getContractAbiConfig(
        { escrowContractId: ESCROW },
        { SOROBAN_ABI_VERIFICATION_ENABLED: "false" }
      ).enabled
    ).toBe(false);
  });
});

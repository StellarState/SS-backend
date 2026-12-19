import { contract } from "@stellar/stellar-sdk";
import type { AppLogger } from "../../observability/logger";
import { logger as globalLogger } from "../../observability/logger";
import { AppError } from "../../utils/http-error";

/**
 * Issue #889 — contract ABI drift verification.
 *
 * The backend calls Soroban contract methods by string name. If a contract is
 * upgraded and a method is renamed, removed, or changes its argument types,
 * those calls only fail at submission time — after the platform has already
 * committed to the operation. This service compares the deployed contract
 * interface against the checked-in expectation at startup and on a schedule,
 * and refuses the affected mutations until the drift is resolved.
 */

export interface ExpectedMethod {
  name: string;
  /**
   * Expected argument types in order, as Soroban spec type names without the
   * `scSpecType` prefix (e.g. `symbol`, `address`, `i128`, `u64`, `vec`).
   * Omit to check presence only.
   */
  inputs?: string[];
  /** Missing optional methods are reported but do not block. Default true. */
  required?: boolean;
}

export interface ExpectedContractInterface {
  /** Human label for logs, e.g. "escrow". */
  label: string;
  contractId: string;
  methods: ExpectedMethod[];
}

export interface DeployedMethod {
  name: string;
  inputs: string[];
}

export type ContractInterfaceFetcher = (contractId: string) => Promise<DeployedMethod[]>;

export type DriftStatus = "healthy" | "drifted" | "unverified";

export interface TypeMismatch {
  method: string;
  expected: string[];
  actual: string[];
}

export interface ContractDriftReport {
  label: string;
  contractId: string;
  status: DriftStatus;
  missing: string[];
  typeMismatches: TypeMismatch[];
  /** Required methods that mutations may not use until the next healthy check. */
  blocked: string[];
  checkedAt: string;
  error?: string;
}

export interface ContractAbiDriftServiceOptions {
  contracts: ExpectedContractInterface[];
  fetchInterface: ContractInterfaceFetcher;
  logger?: AppLogger;
  now?: () => Date;
  /** Upper bound on one interface read; a timeout leaves the contract unverified. */
  timeoutMs?: number;
}

export const DEFAULT_ABI_FETCH_TIMEOUT_MS = 10_000;

/** Normalises an `xdr.ScSpecTypeDef` switch name like `scSpecTypeI128` to `i128`. */
export function normaliseSpecTypeName(name: string): string {
  return name.replace(/^scSpecType/, "").toLowerCase();
}

/** Reads the deployed contract's spec through Soroban RPC. */
export function createRpcInterfaceFetcher(
  rpcUrl: string,
  networkPassphrase: string
): ContractInterfaceFetcher {
  return async (contractId) => {
    const client = await contract.Client.from({
      contractId,
      rpcUrl,
      networkPassphrase,
      allowHttp: rpcUrl.startsWith("http://"),
    });
    return client.spec.funcs().map((fn) => ({
      name: fn.name().toString(),
      inputs: fn.inputs().map((input) => normaliseSpecTypeName(input.type().switch().name)),
    }));
  };
}

export class ContractAbiDriftService {
  private readonly contracts: ExpectedContractInterface[];
  private readonly fetchInterface: ContractInterfaceFetcher;
  private readonly logger: AppLogger;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly reports = new Map<string, ContractDriftReport>();

  constructor(options: ContractAbiDriftServiceOptions) {
    this.contracts = options.contracts;
    this.fetchInterface = options.fetchInterface;
    this.logger = options.logger ?? globalLogger;
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ABI_FETCH_TIMEOUT_MS;
    // Until the first check completes every contract is unverified, so
    // mutations fail closed rather than racing the startup verification.
    for (const c of this.contracts) {
      this.reports.set(c.contractId, this.unverified(c, "not yet verified"));
    }
  }

  async verifyAll(): Promise<ContractDriftReport[]> {
    return Promise.all(this.contracts.map((c) => this.verify(c)));
  }

  getReports(): ContractDriftReport[] {
    return [...this.reports.values()];
  }

  /**
   * Throws 503 CONTRACT_ABI_DRIFT when `method` may not be called on
   * `contractId`. Contracts without configured expectations pass. For a
   * configured contract, a method absent from the expectation is treated as
   * an unknown required method and is refused.
   */
  assertMethodAvailable(contractId: string, method: string): void {
    const expected = this.contracts.find((c) => c.contractId === contractId);
    if (!expected) return;
    const report = this.reports.get(contractId);
    const declared = expected.methods.some((m) => m.name === method);
    if (declared && report && !report.blocked.includes(method)) return;

    const reason = !declared
      ? "method is not declared in the expected contract interface"
      : report?.status === "unverified"
        ? "contract interface has not been verified"
        : "contract interface has drifted";
    this.logger.warn("Contract call blocked by ABI drift check", {
      contract: expected.label,
      contract_id: contractId,
      method,
      reason,
    });
    throw new AppError(
      503,
      `Contract method ${method} is unavailable: ${reason}.`,
      "CONTRACT_ABI_DRIFT"
    );
  }

  private async verify(expected: ExpectedContractInterface): Promise<ContractDriftReport> {
    let report: ContractDriftReport;
    try {
      const deployed = new Map(
        (await this.fetchWithTimeout(expected.contractId)).map((m) => [m.name, m.inputs])
      );
      const missing: string[] = [];
      const typeMismatches: TypeMismatch[] = [];
      const blocked: string[] = [];
      for (const m of expected.methods) {
        const actual = deployed.get(m.name);
        const required = m.required !== false;
        if (!actual) {
          missing.push(m.name);
          if (required) blocked.push(m.name);
        } else if (m.inputs && m.inputs.join(",") !== actual.join(",")) {
          typeMismatches.push({ method: m.name, expected: m.inputs, actual });
          if (required) blocked.push(m.name);
        }
      }
      report = {
        label: expected.label,
        contractId: expected.contractId,
        status: missing.length || typeMismatches.length ? "drifted" : "healthy",
        missing,
        typeMismatches,
        blocked,
        checkedAt: this.now().toISOString(),
      };
    } catch (error) {
      report = this.unverified(expected, error instanceof Error ? error.message : String(error));
    }

    this.reports.set(expected.contractId, report);
    const log = report.status === "healthy" ? this.logger.info : this.logger.error;
    log.call(this.logger, "Contract ABI verification result", {
      contract: report.label,
      contract_id: report.contractId,
      status: report.status,
      missing: report.missing,
      type_mismatches: report.typeMismatches,
      blocked: report.blocked,
      error: report.error,
    });
    return report;
  }

  private fetchWithTimeout(contractId: string): Promise<DeployedMethod[]> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`interface read timed out after ${this.timeoutMs}ms`)),
        this.timeoutMs
      );
      timer.unref?.();
    });
    return Promise.race([this.fetchInterface(contractId), timeout]).finally(() =>
      clearTimeout(timer)
    );
  }

  private unverified(c: ExpectedContractInterface, error: string): ContractDriftReport {
    const blocked = c.methods.filter((m) => m.required !== false).map((m) => m.name);
    return {
      label: c.label,
      contractId: c.contractId,
      status: "unverified",
      missing: [],
      typeMismatches: [],
      blocked,
      checkedAt: this.now().toISOString(),
      error,
    };
  }
}

/**
 * Process-wide verifier consulted by the contract services right before they
 * encode a call. Unset (tests, or verification disabled) means no checks.
 */
let activeVerifier: Pick<ContractAbiDriftService, "assertMethodAvailable"> | null = null;

export function setActiveAbiVerifier(
  verifier: Pick<ContractAbiDriftService, "assertMethodAvailable"> | null
): void {
  activeVerifier = verifier;
}

/** Returns `method` unchanged, or throws if the active verifier blocks it. */
export function assertContractMethod(contractId: string, method: string): string {
  activeVerifier?.assertMethodAvailable(contractId, method);
  return method;
}

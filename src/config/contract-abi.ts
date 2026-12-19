import type {
  ExpectedContractInterface,
  ExpectedMethod,
} from "../services/stellar/contract-abi-drift.service";
import type { SorobanConfig } from "./stellar";

/**
 * Issue #889 — methods the backend calls on each contract. Every name passed
 * to `contract.call(...)` must be listed here, or the drift guard refuses it.
 * Argument types can be pinned per deployment with SOROBAN_EXPECTED_ABI.
 */
export const DEFAULT_EXPECTED_METHODS: Record<string, ExpectedMethod[]> = {
  escrow: [
    { name: "create_escrow" },
    { name: "fund_escrow" },
    { name: "record_payment" },
    { name: "settle_escrow" },
    { name: "register_invoice" },
  ],
  payment_distributor: [{ name: "distribute_payouts" }],
};

export const DEFAULT_ABI_VERIFICATION_INTERVAL_MS = 15 * 60 * 1000;

export interface ContractAbiConfig {
  enabled: boolean;
  intervalMs: number;
  contracts: ExpectedContractInterface[];
}

function parseOverrides(raw: string | undefined): Record<string, ExpectedMethod[]> {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("SOROBAN_EXPECTED_ABI must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("SOROBAN_EXPECTED_ABI must map contract labels to method lists.");
  }
  for (const [label, methods] of Object.entries(parsed)) {
    const valid =
      Array.isArray(methods) &&
      methods.every(
        (m) =>
          m &&
          typeof m.name === "string" &&
          (m.inputs === undefined ||
            (Array.isArray(m.inputs) && m.inputs.every((t: unknown) => typeof t === "string"))) &&
          (m.required === undefined || typeof m.required === "boolean")
      );
    if (!valid) throw new Error(`SOROBAN_EXPECTED_ABI.${label} has an invalid method list.`);
  }
  return parsed as Record<string, ExpectedMethod[]>;
}

export function getContractAbiConfig(
  soroban: Pick<SorobanConfig, "escrowContractId" | "paymentDistributorContractId">,
  env: NodeJS.ProcessEnv = process.env
): ContractAbiConfig {
  const intervalMs = Number(
    env.SOROBAN_ABI_VERIFICATION_INTERVAL_MS ?? DEFAULT_ABI_VERIFICATION_INTERVAL_MS
  );
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
    throw new Error("SOROBAN_ABI_VERIFICATION_INTERVAL_MS must be a non-negative integer.");
  }
  const methods = { ...DEFAULT_EXPECTED_METHODS, ...parseOverrides(env.SOROBAN_EXPECTED_ABI) };
  const ids: Record<string, string | undefined> = {
    escrow: soroban.escrowContractId,
    payment_distributor: soroban.paymentDistributorContractId,
  };
  return {
    enabled: (env.SOROBAN_ABI_VERIFICATION_ENABLED ?? "true").toLowerCase() !== "false",
    intervalMs,
    contracts: Object.entries(ids)
      .filter((entry): entry is [string, string] => Boolean(entry[1]))
      .map(([label, contractId]) => ({ label, contractId, methods: methods[label] ?? [] })),
  };
}

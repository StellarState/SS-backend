import type { AccreditationStatus, AccreditationTier } from "../models/InvestorAccreditation.model";
import type { InvoiceRiskCategory, RiskTier } from "../models/InvestorRiskProfile.model";
import type { InvestmentStatus } from "../types/enums";
import { truncateWalletAddress } from "./kyc";

export const INVESTMENT_ELIGIBILITY_POLICY_VERSION = "2026-12-01.v1";
export const ACCREDITATION_POLICY_VERSION = "1.0.0";
export const RISK_PROFILE_POLICY_VERSION = "1.0.0";

export interface InvestmentEligibilityEvidence {
  policyVersion: string;
  evaluatedAt: string;
  kycStatus: string;
  acknowledgement: {
    termsVersion: string;
    acknowledgedAt: string | null;
  };
  accreditation: {
    policyVersion: string;
    requiresAccreditation: boolean;
    tier: AccreditationTier | null;
    status: AccreditationStatus | null;
    expiresAt: string | null;
    tierLimitUsd: number | null;
  };
  suitability: {
    policyVersion: string;
    required: boolean;
    evaluated: boolean;
    suitable: boolean;
    investorRiskTier: RiskTier | null;
    invoiceRiskCategory: InvoiceRiskCategory | null;
    invoiceRiskScore: number | null;
  };
}

export interface InvestmentEligibilityAuditRecord {
  investmentId: string;
  invoiceId: string;
  investorId: string;
  investorWalletMasked: string | null;
  investmentAmount: string;
  status: InvestmentStatus;
  createdAt: string;
  eligibilityPolicyVersion: string | null;
  eligibilityEvidence: InvestmentEligibilityEvidence | null;
}

/**
 * Strips internal eligibility evidence fields from non-audit investment responses
 * so sensitive compliance snapshots are only exposed to authorized audit flows.
 */
export function stripPrivateEligibilityEvidence<T extends Record<string, unknown>>(
  investment: T
): Omit<T, "eligibilityEvidence" | "eligibilityPolicyVersion"> {
  const {
    eligibilityEvidence: _evidence,
    eligibilityPolicyVersion: _version,
    ...publicFields
  } = investment;
  return publicFields;
}

export function maskAuditWallet(wallet: string | null | undefined): string | null {
  if (!wallet) return null;
  return truncateWalletAddress(wallet);
}

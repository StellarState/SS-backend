import { AppDataSource } from "../config/data-source";
import { UserConsentRecord } from "../models/UserConsentRecord.model";
import { AppError } from "../utils/AppError";

const consentRepo = () => AppDataSource.getRepository(UserConsentRecord);

/**
 * Service for managing user consent records.
 * Issue #908 — append-only consent tracking for risky actions.
 */
export class UserConsentService {
  /**
   * Record user consent for a risky action.
   */
  static async recordConsent(
    userId: string,
    actionType: string,
    policyVersion: string
  ): Promise<UserConsentRecord> {
    const record = consentRepo().create({
      userId,
      actionType,
      policyVersion,
    });

    return await consentRepo().save(record);
  }

  /**
   * Verify that user has consented to the current policy version for an action.
   */
  static async verifyConsent(
    userId: string,
    actionType: string,
    requiredPolicyVersion: string
  ): Promise<boolean> {
    const record = await consentRepo().findOne({
      where: {
        userId,
        actionType,
        policyVersion: requiredPolicyVersion,
      },
      order: { createdAt: "DESC" },
    });

    return !!record;
  }

  /**
   * Get consent records for audit purposes.
   */
  static async getConsentHistory(
    userId: string
  ): Promise<UserConsentRecord[]> {
    return await consentRepo().find({
      where: { userId },
      order: { createdAt: "DESC" },
    });
  }
}

import crypto from "crypto";
import { KycService } from "../src/services/kyc.service";
import { KYCStatus, KYCVerificationType, NotificationType } from "../src/types/enums";
import type { NotificationService } from "../src/services/notification.service";

function createHarness(notificationService?: NotificationService) {
  const user = { id: "user-1" };
  const verification = {
    id: "verification-1",
    userId: user.id,
    verificationType: KYCVerificationType.IDENTITY,
    status: KYCStatus.PENDING,
    documents: null,
    verifiedAt: null as Date | null,
  };
  const userRepository = {
    findOneBy: jest.fn().mockResolvedValue(user),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const verificationRepository = {
    create: jest.fn((value) => ({ ...verification, ...value })),
    save: jest.fn(async (value) => value),
    findOneBy: jest.fn().mockResolvedValue(verification),
    findOne: jest.fn().mockResolvedValue(verification),
  };
  const manager = {
    getRepository: jest.fn((entity) =>
      entity.name === "User" ? userRepository : verificationRepository
    ),
  };
  const dataSource = {
    transaction: jest.fn(async (callback) => callback(manager)),
  };
  const appLogger = {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  };
  const service = new KycService(
    dataSource as any,
    "webhook-secret",
    appLogger as any,
    notificationService
  );
  return { service, userRepository, verificationRepository, appLogger };
}

describe("KycService", () => {
  it("submits a verification and moves the user to pending", async () => {
    const { service, userRepository, verificationRepository } = createHarness();
    const result = await service.submitKycVerification("user-1", {
      providerReference: "provider-123",
    });
    expect(result.status).toBe(KYCStatus.PENDING);
    expect(verificationRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        verificationType: KYCVerificationType.IDENTITY,
        documents: { providerReference: "provider-123" },
      })
    );
    expect(userRepository.update).toHaveBeenCalledWith("user-1", {
      kycStatus: KYCStatus.PENDING,
      isKycVerified: false,
    });
  });

  it("validates HMAC signatures using the raw body", () => {
    const { service } = createHarness();
    const body = Buffer.from('{"userId":"user-1"}');
    const timestamp = String(Date.now());
    const signature = crypto
      .createHmac("sha256", "webhook-secret")
      .update(`${timestamp}.${body.toString("utf8")}`)
      .digest("hex");
    expect(service.verifyWebhookSignature(body, `sha256=${signature}`, timestamp)).toBe(true);
    expect(service.verifyWebhookSignature(body, "sha256=deadbeef", timestamp)).toBe(false);
    expect(service.verifyWebhookSignature(body, `sha256=${signature}`, "1")).toBe(false);
  });

  it("audits key rotation and records only the key ID that verified", () => {
    const appLogger = {
      info: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn(),
    };
    const currentKey = { id: "kyc-key-2026", secret: "current-webhook-secret" };
    const previousKey = {
      id: "kyc-key-2025",
      secret: "previous-webhook-secret",
      expiresAt: Date.now() + 60_000,
    };
    const service = new KycService(
      {} as any,
      { current: currentKey, previous: previousKey },
      appLogger as any
    );
    const timestamp = String(Date.now());
    const body = Buffer.from('{"userId":"user-1"}');
    const signature = crypto
      .createHmac("sha256", previousKey.secret)
      .update(`${timestamp}.${body.toString("utf8")}`)
      .digest("hex");

    expect(service.verifyWebhookSignatureWithKey(body, signature, timestamp)).toEqual({
      timestamp,
      keyId: previousKey.id,
    });
    expect(appLogger.info).toHaveBeenNthCalledWith(
      1,
      "kyc.webhook.key.rotation.configured",
      expect.objectContaining({
        current_key_id: currentKey.id,
        previous_key_id: previousKey.id,
      })
    );
    expect(appLogger.info).toHaveBeenNthCalledWith(
      2,
      "kyc.webhook.signature.verified",
      expect.objectContaining({ key_id: previousKey.id })
    );
    expect(JSON.stringify(appLogger.info.mock.calls)).not.toContain(currentKey.secret);
    expect(JSON.stringify(appLogger.info.mock.calls)).not.toContain(previousKey.secret);
  });

  it.each([
    [KYCStatus.APPROVED, true],
    [KYCStatus.REJECTED, false],
  ])("processes %s webhook transitions", async (status, isKycVerified) => {
    const { service, userRepository, verificationRepository, appLogger } = createHarness();
    await service.processWebhook({ userId: "user-1", status });
    expect(verificationRepository.save).toHaveBeenCalledWith(expect.objectContaining({ status }));
    expect(userRepository.update).toHaveBeenCalledWith("user-1", {
      kycStatus: status,
      isKycVerified,
    });
    expect(appLogger.info).toHaveBeenCalledWith(
      "kyc.webhook.processed",
      expect.objectContaining({ status })
    );
  });

  it("rejects unsupported webhook transitions", async () => {
    const { service } = createHarness();
    await expect(
      service.processWebhook({ userId: "user-1", status: KYCStatus.PENDING })
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("KycService — notification paths", () => {
  function buildNotificationService(
    overrides: Partial<{ createNotification: jest.Mock }> = {}
  ): NotificationService {
    return {
      createNotification: jest.fn().mockResolvedValue(undefined),
      ...overrides,
    } as unknown as NotificationService;
  }

  it.each([
    [KYCStatus.APPROVED, NotificationType.KYC_APPROVED, "KYC Approved"],
    [KYCStatus.REJECTED, NotificationType.KYC_REJECTED, "KYC Status Updated"],
  ] as const)(
    "calls createNotification with correct type/title for %s webhook",
    async (status, expectedType, expectedTitle) => {
      const notificationService = buildNotificationService();
      const { service } = createHarness(notificationService);

      await service.processWebhook({ userId: "user-1", status });

      expect(notificationService.createNotification).toHaveBeenCalledWith(
        "user-1",
        expectedType,
        expectedTitle,
        expect.any(String),
        expect.objectContaining({ status })
      );
    }
  );

  it("does not call createNotification when no notificationService is provided", async () => {
    const { service } = createHarness();
    // processWebhook must not throw even without a notification service
    await expect(
      service.processWebhook({ userId: "user-1", status: KYCStatus.APPROVED })
    ).resolves.toBeUndefined();
  });

  it("swallows createNotification errors and logs a warning", async () => {
    const notificationService = buildNotificationService({
      createNotification: jest.fn().mockRejectedValue(new Error("db down")),
    });
    const { service, appLogger } = createHarness(notificationService);

    // processWebhook must still resolve successfully
    await expect(
      service.processWebhook({ userId: "user-1", status: KYCStatus.APPROVED })
    ).resolves.toBeUndefined();

    expect(appLogger.warn).toHaveBeenCalledWith(
      "kyc.notification.failed",
      expect.objectContaining({ user_id: "user-1" })
    );
  });
});

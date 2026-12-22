import "reflect-metadata";
import { DataSource } from "typeorm";
import { createTestDataSource } from "../helpers/test-data-source";
import { Notification } from "../../src/models/Notification.model";
import { KycEvent } from "../../src/models/KycEvent.model";
import { InvestmentEvent } from "../../src/models/InvestmentEvent.model";
import { SettlementEvent } from "../../src/models/SettlementEvent.model";
import { createNotificationService } from "../../src/services/notification.service";
import { NotificationType, UserType, KYCStatus } from "../../src/types/enums";
import { User } from "../../src/models/User.model";

/**
 * Issue #999: the aggregated (DataSource-backed) branch of
 * `NotificationService.listNotifications` sorted only by `createdAt` and
 * paginated by `(page - 1) * limit` offset, even while advertising a
 * `nextCursor`. Two bugs followed: rows sharing an exact timestamp had no
 * deterministic order, and a row inserted anywhere in the list before the
 * end could shift every later page by one, duplicating or skipping a row.
 */
describe("NotificationService aggregated listing — deterministic cursor pagination", () => {
  let dataSource: DataSource;
  let userId: string;

  beforeAll(async () => {
    dataSource = await createTestDataSource([KycEvent, InvestmentEvent, SettlementEvent]);
    await dataSource.synchronize(true);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await dataSource.getRepository(Notification).clear();
    await dataSource.getRepository(User).clear();
    userId = "11111111-1111-4111-8111-111111111111";
    await dataSource.getRepository(User).insert({
      id: userId,
      stellarAddress: "GTESTUSER0000000000000000000000000000000000000000000",
      email: null,
      userType: UserType.INVESTOR,
      kycStatus: KYCStatus.PENDING,
    });
  });

  async function insertNotification(id: string, createdAt: Date, title: string) {
    const repo = dataSource.getRepository(Notification);
    await repo.insert({
      id,
      userId,
      type: NotificationType.INVOICE,
      title,
      message: title,
      read: false,
      dedupeKey: null,
      createdAt,
    });
  }

  it("orders rows with an identical createdAt deterministically across pages (no gaps, no repeats)", async () => {
    const sameInstant = new Date("2026-01-01T00:00:00.000Z");
    await insertNotification("aaaaaaaa-0000-4000-8000-000000000001", sameInstant, "A");
    await insertNotification("aaaaaaaa-0000-4000-8000-000000000002", sameInstant, "B");
    await insertNotification("aaaaaaaa-0000-4000-8000-000000000003", sameInstant, "C");

    const service = createNotificationService(dataSource);

    const page1 = await service.listNotifications({ userId, limit: 2 });
    expect(page1.data).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await service.listNotifications({
      userId,
      limit: 2,
      cursor: page1.nextCursor,
    });
    expect(page2.data).toHaveLength(1);
    expect(page2.hasMore).toBe(false);

    const seenIds = [...page1.data, ...page2.data].map((n) => n.id);
    expect(new Set(seenIds).size).toBe(3);
    expect(seenIds.sort()).toEqual(
      [
        "aaaaaaaa-0000-4000-8000-000000000001",
        "aaaaaaaa-0000-4000-8000-000000000002",
        "aaaaaaaa-0000-4000-8000-000000000003",
      ].sort()
    );
  });

  it("does not duplicate or drop an already-fetched row when a new row is inserted before the next page is fetched", async () => {
    const older = new Date("2026-01-01T00:00:00.000Z");
    const newer = new Date("2026-01-02T00:00:00.000Z");
    await insertNotification("bbbbbbbb-0000-4000-8000-000000000001", older, "older");
    await insertNotification("bbbbbbbb-0000-4000-8000-000000000002", newer, "newer");

    const service = createNotificationService(dataSource);

    // Default sort is newest-first, so page 1 returns "newer".
    const page1 = await service.listNotifications({ userId, limit: 1 });
    expect(page1.data.map((n) => n.id)).toEqual(["bbbbbbbb-0000-4000-8000-000000000002"]);
    expect(page1.hasMore).toBe(true);

    // Simulate a concurrent insert landing between the two existing rows.
    const concurrent = new Date("2026-01-01T12:00:00.000Z");
    await insertNotification("bbbbbbbb-0000-4000-8000-000000000003", concurrent, "concurrent");

    const page2 = await service.listNotifications({
      userId,
      limit: 2,
      cursor: page1.nextCursor,
    });

    // page2 must pick up exactly what comes strictly after the cursor
    // ("concurrent", then "older") and must not repeat "newer", which page 1
    // already returned.
    expect(page2.data.map((n) => n.id)).toEqual([
      "bbbbbbbb-0000-4000-8000-000000000003",
      "bbbbbbbb-0000-4000-8000-000000000001",
    ]);
    expect(page2.hasMore).toBe(false);
  });
});

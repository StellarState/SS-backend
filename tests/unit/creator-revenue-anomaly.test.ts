import express from "express";
import request from "supertest";
import {
  CreatorRevenueAnomalyService,
  validateRevenueAnomalyThresholds,
  type RevenueAnomalyRecord,
} from "../../src/services/creator-revenue-anomaly.service";
import { createAdminRevenueAnomaliesRouter } from "../../src/routes/admin/revenue-anomalies.routes";

describe("Creator revenue anomaly detection (#899)", () => {
  it("validates bounded threshold configuration and rejects invalid values", () => {
    const defaults = validateRevenueAnomalyThresholds();
    expect(defaults.windowSize).toBe(14);
    expect(defaults.minSampleSize).toBe(5);

    expect(() => validateRevenueAnomalyThresholds({ windowSize: 2 })).toThrow(/windowSize/);
    expect(() => validateRevenueAnomalyThresholds({ windowSize: 1001 })).toThrow(/windowSize/);
    expect(() => validateRevenueAnomalyThresholds({ windowSize: 5, minSampleSize: 6 })).toThrow(
      /minSampleSize/
    );
    expect(() => validateRevenueAnomalyThresholds({ spikeMultiplier: 1 })).toThrow(
      /spikeMultiplier/
    );
    expect(() => validateRevenueAnomalyThresholds({ dropRatio: 1 })).toThrow(/dropRatio/);
    expect(() => validateRevenueAnomalyThresholds({ zScoreThreshold: Number.NaN })).toThrow(
      /zScoreThreshold/
    );
  });

  it("suppresses early false positives with explicit reason and sample size until baseline matures", async () => {
    const alerts: RevenueAnomalyRecord[] = [];
    const service = new CreatorRevenueAnomalyService({
      thresholds: { windowSize: 10, minSampleSize: 4, spikeMultiplier: 3, dropRatio: 0.25 },
      onAlert: (a) => {
        alerts.push(a);
      },
    });

    for (let i = 0; i < 4; i += 1) {
      const res = await service.evaluateMovement({
        creatorId: "GCREATOR1234567890ABCDEF",
        revenueType: "royalty",
        amount: 100 + i,
      });
      expect(res.detected).toBe(false);
      expect(res.suppressed).toBe(true);
      expect(res.suppressionReason).toBe("INSUFFICIENT_SAMPLE_SIZE");
      expect(res.sampleSize).toBe(i);
    }

    expect(alerts).toHaveLength(0);

    // Normal observation within threshold -> not detected, includes sampleSize & reason
    const normal = await service.evaluateMovement({
      creatorId: "GCREATOR1234567890ABCDEF",
      revenueType: "royalty",
      amount: 105,
    });
    expect(normal.detected).toBe(false);
    expect(normal.suppressionReason).toBe("WITHIN_THRESHOLD");
    expect(normal.sampleSize).toBe(4);
    expect(alerts).toHaveLength(0);
  });

  it("detects spikes and drops, emits alerts without exposing raw amounts, and groups by creator & type", async () => {
    const alerts: RevenueAnomalyRecord[] = [];
    const service = new CreatorRevenueAnomalyService({
      thresholds: {
        windowSize: 10,
        minSampleSize: 4,
        spikeMultiplier: 3,
        dropRatio: 0.25,
        zScoreThreshold: 2.0,
      },
      onAlert: (a) => {
        alerts.push(a);
      },
    });

    // Build baseline for creator A royalty (~100) and creator A dividend (~200)
    const creatorA = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    for (const amount of [98, 102, 100, 101, 99]) {
      await service.evaluateMovement({ creatorId: creatorA, revenueType: "royalty", amount });
    }
    for (const amount of [195, 205, 200, 198, 202]) {
      await service.evaluateMovement({ creatorId: creatorA, revenueType: "dividend", amount });
    }

    // Trigger royalty spike (750 = 7.5x -> critical) and dividend drop (20 = 0.1x -> critical)
    const spikeRes = await service.evaluateMovement({
      creatorId: creatorA,
      revenueType: "royalty",
      amount: 750,
    });
    expect(spikeRes.detected).toBe(true);
    expect(spikeRes.anomaly?.direction).toBe("spike");
    expect(spikeRes.anomaly?.severity).toBe("critical");
    expect(spikeRes.anomaly?.sampleSize).toBe(5);
    expect(spikeRes.anomaly?.creatorRef).toBe("GAAA...AWHF");
    // Ensure raw payout amount (750) is never leaked in anomaly record
    expect(JSON.stringify(spikeRes.anomaly)).not.toContain("750");

    const dropRes = await service.evaluateMovement({
      creatorId: creatorA,
      revenueType: "dividend",
      amount: 20,
    });
    expect(dropRes.detected).toBe(true);
    expect(dropRes.anomaly?.direction).toBe("drop");
    expect(dropRes.anomaly?.severity).toBe("critical");
    expect(alerts).toHaveLength(2);

    // Expose grouped anomalies via admin route
    const app = express();
    app.use("/admin/revenue-anomalies", createAdminRevenueAnomaliesRouter(service));

    const res = await request(app).get("/admin/revenue-anomalies");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.totalAnomalies).toBe(2);
    expect(res.body.data.groups).toHaveLength(2);

    const royaltyOnly = await request(app).get("/admin/revenue-anomalies?revenueType=royalty");
    expect(royaltyOnly.status).toBe(200);
    expect(royaltyOnly.body.data.totalAnomalies).toBe(1);
    expect(royaltyOnly.body.data.groups[0].revenueType).toBe("royalty");
  });
});

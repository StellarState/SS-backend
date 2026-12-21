import * as fs from "fs";
import * as path from "path";
import { extractRouteAuthMatrix, type RouteAuthEntry } from "../src/tools/route-auth-matrix";

const BASELINE_PATH = path.resolve(__dirname, "..", "docs", "route-auth-matrix.json");

function keyOf(entry: RouteAuthEntry): string {
  return `${entry.file} ${entry.method} ${entry.path}`;
}

describe("authentication requirement matrix (issue #998)", () => {
  it("has a committed baseline file", () => {
    expect(fs.existsSync(BASELINE_PATH)).toBe(true);
  });

  it("matches the live-extracted classification for every route", () => {
    const live = extractRouteAuthMatrix();
    const baseline: RouteAuthEntry[] = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));

    const liveByKey = new Map(live.map((e) => [keyOf(e), e]));
    const baselineByKey = new Map(baseline.map((e) => [keyOf(e), e]));

    const added = [...liveByKey.keys()].filter((k) => !baselineByKey.has(k));
    const removed = [...baselineByKey.keys()].filter((k) => !liveByKey.has(k));
    const changed = [...liveByKey.entries()]
      .filter(([k]) => baselineByKey.has(k))
      .filter(([k, e]) => baselineByKey.get(k)!.classification !== e.classification)
      .map(
        ([k, e]) =>
          `${k}: baseline=${baselineByKey.get(k)!.classification} live=${e.classification}`
      );

    const regenerateHint =
      "If this is an intended change, regenerate both files:\n" +
      "  npx ts-node src/tools/route-auth-matrix.ts > docs/route-auth-matrix.json\n" +
      "  npx ts-node src/tools/generate-route-auth-doc.ts";

    expect({ added, removed, changed }).toEqual({ added: [], removed: [], changed: [] });
    // Re-asserted below only so a failure prints the regeneration hint too.
    if (added.length || removed.length || changed.length) {
      throw new Error(regenerateHint);
    }
  });

  it("classifies every route as anonymous, authenticated, or admin (never unknown)", () => {
    const live = extractRouteAuthMatrix();
    expect(live.length).toBeGreaterThan(0);
    for (const entry of live) {
      expect(["anonymous", "authenticated", "admin"]).toContain(entry.classification);
    }
  });
});

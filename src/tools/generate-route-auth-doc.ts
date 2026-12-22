import * as fs from "fs";
import * as path from "path";
import { extractRouteAuthMatrix } from "./route-auth-matrix";

/**
 * Regenerates docs/route-auth-matrix.md from the live extraction. Run via
 * `npx ts-node src/tools/generate-route-auth-doc.ts` after a route change
 * that's a genuine, intended classification change — then re-run the
 * extractor to refresh docs/route-auth-matrix.json too, so both the test
 * baseline and the docs move together.
 */
function main() {
  const matrix = extractRouteAuthMatrix();
  const byFile = new Map<string, typeof matrix>();
  for (const entry of matrix) {
    const list = byFile.get(entry.file) ?? [];
    list.push(entry);
    byFile.set(entry.file, list);
  }

  const lines: string[] = [
    "# Authentication requirement matrix",
    "",
    "Generated from `src/tools/route-auth-matrix.ts`, which statically reads",
    "every `router.<verb>(path, ...)` call under `src/routes/**` and classifies",
    "it by the actual middleware applied — directly, via a local alias, via a",
    "whole-router `router.use(gate)` gate, or inherited through a sub-router",
    "mount — not by a hand-maintained list. `tests/route-auth-matrix.test.ts`",
    "fails CI if a route's live classification no longer matches the committed",
    "baseline in `docs/route-auth-matrix.json`, so this file can't silently",
    "drift from what the code does.",
    "",
    "Classifications: **anonymous** (no credential required), **authenticated**",
    "(any valid wallet/session token), **admin** (admin role or admin API key).",
    "",
    "Known limitation: the extractor tracks blanket `router.use(gate)` gates",
    "and sub-router mounts per file/one level deep, which matches every",
    "pattern currently in this repo, but does not execute the app — a gate",
    "applied in a way this static reader can't see would not be caught.",
    "",
  ];

  for (const file of [...byFile.keys()].sort()) {
    lines.push(`## \`${file}\``, "", "| Method | Path | Classification |", "| --- | --- | --- |");
    for (const entry of byFile.get(file)!.sort((a, b) => a.path.localeCompare(b.path))) {
      lines.push(`| ${entry.method} | \`${entry.path}\` | ${entry.classification} |`);
    }
    lines.push("");
  }

  const outPath = path.resolve(__dirname, "..", "..", "docs", "route-auth-matrix.md");
  fs.writeFileSync(outPath, lines.join("\n"));
  process.stdout.write(`Wrote ${outPath}\n`);
}

main();

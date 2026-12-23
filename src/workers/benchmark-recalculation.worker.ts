import { type DataSource } from "typeorm";
import { BenchmarkService } from "../services/benchmark.service";
import { Invoice } from "../models/Invoice.model";
import { logger } from "../observability/logger";

const inFlight = new Map<string, Promise<void>>();

export interface RunBenchmarkRecalculationJobOptions {
  sector?: string;
  maxRetries?: number;
  retryDelayMs?: number;
}

export async function runBenchmarkRecalculationJob(
  dataSource: DataSource,
  options?: RunBenchmarkRecalculationJobOptions
): Promise<void> {
  const service = new BenchmarkService(dataSource);
  const sectors = options?.sector
    ? [options.sector.trim().toLowerCase()]
    : await loadSectors(dataSource);

  for (const sector of sectors) {
    const key = sector;
    if (inFlight.has(key)) {
      await inFlight.get(key);
      continue;
    }
    const promise = (async () => {
      const maxRetries = Math.max(0, options?.maxRetries ?? 3);
      const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 1000);
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        try {
          await service.recalculateBenchmark(sector);
          return;
        } catch (err) {
          if (attempt > maxRetries) throw err;
          const delay = retryDelayMs * 2 ** (attempt - 1);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    })();
    inFlight.set(key, promise);
    try {
      await promise;
    } finally {
      inFlight.delete(key);
    }
  }
}

async function loadSectors(dataSource: DataSource): Promise<string[]> {
  const rows = await dataSource.getRepository(Invoice).find();
  const sectors = new Set<string>();
  for (const inv of rows) {
    if (inv.category) sectors.add(inv.category.trim().toLowerCase());
  }
  return Array.from(sectors);
}

export function scheduleBenchmarkRecalculationJob(
  dataSource: DataSource,
  options?: RunBenchmarkRecalculationJobOptions
): { stop: () => void } {
  const handle = setInterval(
    () => {
      void runBenchmarkRecalculationJob(dataSource, options).catch((err) =>
        logger.error("benchmark recalculation failed", { error: (err as Error).message })
      );
    },
    60 * 60 * 1000
  );
  if (typeof handle.unref === "function") handle.unref();
  return { stop: () => clearInterval(handle) };
}

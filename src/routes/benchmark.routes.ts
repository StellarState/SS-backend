import { Router } from "express";
import { BenchmarkController } from "../controllers/benchmark.controller";
import type { BenchmarkService } from "../services/benchmark.service";

export interface BenchmarkRouterDependencies {
  benchmarkService: BenchmarkService;
}

export function createBenchmarkRouter({ benchmarkService }: BenchmarkRouterDependencies): Router {
  const router = Router();
  const controller = new BenchmarkController(benchmarkService);

  // GET /api/v1/benchmarks/methodologies — registered formula versions (#893).
  // Registered before /:sector so "methodologies" is not read as a sector.
  router.get("/methodologies", controller.listMethodologies);

  // GET /api/v1/benchmarks/:sector — current averages with methodology (#676, #893)
  router.get("/:sector", controller.getSectorBenchmark);

  // GET /api/v1/benchmarks/:sector/snapshots[/:snapshotId] — audit trail (#893)
  router.get("/:sector/snapshots", controller.listSnapshots);
  router.get("/:sector/snapshots/:snapshotId", controller.getSnapshot);

  return router;
}

/**
 * Invoice-scoped benchmark + boost routes (#676, #678). Mounted under
 * `/api/v1/invoices` alongside the existing invoice router.
 */
export function createInvoiceBenchmarkRouter({
  benchmarkService,
}: BenchmarkRouterDependencies): Router {
  const router = Router();
  const controller = new BenchmarkController(benchmarkService);

  // GET /api/v1/invoices/:invoiceId/benchmark — invoice vs sector benchmark
  router.get("/:invoiceId/benchmark", controller.getInvoiceBenchmark);

  return router;
}

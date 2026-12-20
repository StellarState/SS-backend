import { Request, Response } from "express";
import type { BenchmarkService } from "../services/benchmark.service";

export class BenchmarkController {
  constructor(private readonly benchmarkService: BenchmarkService) {}

  /** GET /api/v1/benchmarks/:sector[?formula_version=] */
  getSectorBenchmark = async (req: Request, res: Response) => {
    try {
      const sector = String(req.params.sector);
      const raw = req.query.formula_version;
      const formulaVersion = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
      const benchmark = await this.benchmarkService.getSectorBenchmark(sector, formulaVersion);
      return res.status(200).json({ success: true, data: benchmark });
    } catch (err: unknown) {
      return sendError(res, err);
    }
  };

  /** GET /api/v1/benchmarks/methodologies (issue #893) */
  listMethodologies = (_req: Request, res: Response) => {
    return res.status(200).json({ success: true, data: this.benchmarkService.listMethodologies() });
  };

  /** GET /api/v1/benchmarks/:sector/snapshots (issue #893) */
  listSnapshots = async (req: Request, res: Response) => {
    try {
      const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "20"), 10) || 20));
      const result = await this.benchmarkService.listSnapshots(
        String(req.params.sector),
        page,
        limit
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err: unknown) {
      return sendError(res, err);
    }
  };

  /** GET /api/v1/benchmarks/:sector/snapshots/:snapshotId (issue #893) */
  getSnapshot = async (req: Request, res: Response) => {
    try {
      const snapshot = await this.benchmarkService.getSnapshot(
        String(req.params.sector),
        String(req.params.snapshotId)
      );
      return res.status(200).json({ success: true, data: snapshot });
    } catch (err: unknown) {
      return sendError(res, err);
    }
  };

  /** GET /api/v1/invoices/:invoiceId/benchmark */
  getInvoiceBenchmark = async (req: Request, res: Response) => {
    try {
      const invoiceId = String(
        req.params.invoiceId ?? (req.params as Record<string, string>).invoice_id
      );
      const comparison = await this.benchmarkService.getInvoiceBenchmark(invoiceId);
      return res.status(200).json({ success: true, data: comparison });
    } catch (err: unknown) {
      return sendError(res, err);
    }
  };
}

function sendError(res: Response, err: unknown): Response {
  const statusCode =
    (err as { statusCode?: number }).statusCode || (err as { status?: number }).status || 500;
  return res.status(statusCode).json({
    error: {
      code: (err as { code?: string }).code || "INTERNAL_ERROR",
      message: (err as { message?: string }).message || "Internal server error",
    },
  });
}

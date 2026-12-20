import { Router } from "express";
import type { Request, Response } from "express";
import type { WorkerHealthRegistry } from "@/observability/worker-health";

export function createWorkerHealthRouter(workerHealthRegistry: WorkerHealthRegistry): Router {
  const router = Router();

  router.get("/", (_req: Request, res: Response) => {
    const workers = workerHealthRegistry.getSnapshot();
    const healthy = workers.every((worker) => worker.state !== "error");
    res.status(healthy ? 200 : 503).json({ success: healthy, data: { workers } });
  });

  return router;
}

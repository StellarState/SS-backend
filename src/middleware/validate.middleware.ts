import type { NextFunction, Request, Response } from "express";
import type { ZodType } from "zod";
import { HttpError } from "../utils/http-error";

export function validateBody<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      next(
        new HttpError(
          400,
          "Request validation failed.",
          result.error.issues.map((issue) => issue.message)
        )
      );
      return;
    }

    req.body = result.data;
    next();
  };
}

export function validateQuery<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      next(
        new HttpError(
          400,
          "Query validation failed.",
          result.error.issues.map((issue) => issue.message)
        )
      );
      return;
    }

    req.query = result.data as Request["query"];
    next();
  };
}

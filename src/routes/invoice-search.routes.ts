import type { Request, Response } from "express";
import { z } from "zod";

import {
  SEARCH_MAX_LIMIT,
  SEARCHABLE_STATUSES,
  type InvoiceSearchService,
} from "../services/invoice-search.service";
import type { InvoiceStatus } from "../types/enums";
import { PublicAppError } from "../utils/http-error";

const AMOUNT = z.string().regex(/^\d+(\.\d{1,4})?$/);

export const invoiceSearchQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    /** One status or a comma-separated list; marketplace-visible statuses only. */
    status: z
      .string()
      .transform((value, ctx) => {
        const statuses = value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (
          statuses.length === 0 ||
          statuses.some((s) => !SEARCHABLE_STATUSES.includes(s as InvoiceStatus))
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `status must be one of: ${SEARCHABLE_STATUSES.join(", ")}`,
          });
          return z.NEVER;
        }
        return [...new Set(statuses)] as InvoiceStatus[];
      })
      .optional(),
    min_amount: AMOUNT.optional(),
    max_amount: AMOUNT.optional(),
    due_before: z.coerce.date().optional(),
    due_after: z.coerce.date().optional(),
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(SEARCH_MAX_LIMIT).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.min_amount !== undefined &&
      value.max_amount !== undefined &&
      Number(value.min_amount) > Number(value.max_amount)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "min_amount must not exceed max_amount",
      });
    }
    if (value.due_before && value.due_after && value.due_after > value.due_before) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "due_after must not be later than due_before",
      });
    }
  });

/**
 * GET /api/v1/invoices/search — public marketplace search. Full-text match on
 * issuer name and description (ranked by relevance) combined with status,
 * amount and due-date filters; cursor-paginated.
 */
export function createInvoiceSearchHandler(searchService: InvoiceSearchService) {
  return async (req: Request, res: Response): Promise<void> => {
    const parsed = invoiceSearchQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new PublicAppError(
        400,
        "Request validation failed.",
        "VALIDATION_ERROR",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
      );
    }
    const value = parsed.data;

    const result = await searchService.search({
      q: value.q,
      status: value.status,
      minAmount: value.min_amount,
      maxAmount: value.max_amount,
      dueBefore: value.due_before,
      dueAfter: value.due_after,
      cursor: value.cursor,
      limit: value.limit,
    });

    res.json({
      success: true,
      data: result.items,
      meta: {
        limit: result.limit,
        hasNextPage: result.nextCursor !== null,
        nextCursor: result.nextCursor,
        ranked: Boolean(value.q?.trim()),
      },
    });
  };
}

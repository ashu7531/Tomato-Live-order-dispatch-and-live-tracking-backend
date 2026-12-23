import type { NextFunction, Request, Response } from "express";
import type { ZodTypeAny } from "zod";
import { AppError } from "../utils/errors.js";

interface ValidationSchemas {
  body?: ZodTypeAny;
  params?: ZodTypeAny;
  query?: ZodTypeAny;
}

export function validate(schemas: ValidationSchemas) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (schemas.params) {
      const result = schemas.params.safeParse(req.params);
      if (!result.success) {
        next(
          AppError.badRequest(
            "Invalid path parameters",
            result.error.flatten(),
            "VALIDATION_ERROR"
          )
        );
        return;
      }
      req.params = result.data;
    }

    if (schemas.query) {
      const result = schemas.query.safeParse(req.query);
      if (!result.success) {
        next(
          AppError.badRequest(
            "Invalid query parameters",
            result.error.flatten(),
            "VALIDATION_ERROR"
          )
        );
        return;
      }
      req.query = result.data;
    }

    if (schemas.body) {
      const result = schemas.body.safeParse(req.body);
      if (!result.success) {
        next(
          AppError.badRequest(
            "Invalid request body",
            result.error.flatten(),
            "VALIDATION_ERROR"
          )
        );
        return;
      }
      req.body = result.data;
    }

    next();
  };
}

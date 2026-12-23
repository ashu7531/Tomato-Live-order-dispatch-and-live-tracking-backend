import type { NextFunction, Request, Response } from "express";
import type { ApiErrorBody } from "../types/domain.js";
import { AppError } from "../utils/errors.js";

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(AppError.notFound(`Route not found: ${req.method} ${req.originalUrl}`));
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    const body: ApiErrorBody = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    };
    res.status(err.statusCode).json(body);
    return;
  }

  // Handle malformed JSON bodies from express.json()
  if (err instanceof SyntaxError && "body" in err) {
    const body: ApiErrorBody = {
      error: {
        code: "INVALID_JSON",
        message: "Request body contains invalid JSON",
      },
    };
    res.status(400).json(body);
    return;
  }

  console.error("Unhandled error:", err);
  const body: ApiErrorBody = {
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected internal error occurred",
    },
  };
  res.status(500).json(body);
}

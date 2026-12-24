import type { NextFunction, Request, Response } from "express";
import jwt, { type SignOptions } from "jsonwebtoken";
import type { Role } from "../types/domain.js";
import { AppError } from "../utils/errors.js";

export interface JwtClaims {
  sub: string;
  email: string;
  name: string;
  role: Role;
  riderId?: string;
  restaurantId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtClaims;
    }
  }
}

export function signToken(
  claims: JwtClaims,
  secret: string,
  expiresIn: string
): string {
  return jwt.sign(claims, secret, {
    expiresIn: expiresIn as SignOptions["expiresIn"],
  });
}

export function createAuthenticateMiddleware(
  secret: string,
  options: { allowQueryToken?: boolean } = {}
) {
  return function authenticate(
    req: Request,
    _res: Response,
    next: NextFunction
  ): void {
    const header = req.headers.authorization;
    let token: string | undefined;

    if (header && header.startsWith("Bearer ")) {
      token = header.slice("Bearer ".length).trim();
    } else if (
      options.allowQueryToken &&
      typeof req.query.token === "string" &&
      req.query.token.trim().length > 0
    ) {
      // Browser EventSource cannot set Authorization headers, so SSE routes may accept ?token=
      token = req.query.token.trim();
    }

    if (!token) {
      next(AppError.unauthorized("Missing or invalid Authorization header"));
      return;
    }

    try {
      const payload = jwt.verify(token, secret) as JwtClaims;
      if (!payload.sub || !payload.role) {
        next(AppError.unauthorized("Invalid token claims"));
        return;
      }
      req.user = payload;
      next();
    } catch {
      next(AppError.unauthorized("Invalid or expired token", "INVALID_TOKEN"));
    }
  };
}

export function requireRole(...allowedRoles: Role[]) {
  return function roleGuard(
    req: Request,
    _res: Response,
    next: NextFunction
  ): void {
    if (!req.user) {
      next(AppError.unauthorized());
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      next(
        AppError.forbidden(
          `Role '${req.user.role}' is not allowed to access this resource`
        )
      );
      return;
    }
    next();
  };
}

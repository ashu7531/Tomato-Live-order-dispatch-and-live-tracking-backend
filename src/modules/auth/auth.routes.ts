import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { Router } from "express";
import { z } from "zod";
import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import {
  createAuthenticateMiddleware,
  signToken,
} from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { ROLES, type Role } from "../../types/domain.js";
import { AppError } from "../../utils/errors.js";

const registerSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(ROLES),
  restaurant_name: z.string().min(1).max(120).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: Role;
  created_at: string;
}

export function createAuthRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(config.JWT_SECRET);

  router.post(
    "/register",
    validate({ body: registerSchema }),
    async (req, res, next) => {
      try {
        const input = req.body as z.infer<typeof registerSchema>;
        const normalizedEmail = input.email.trim().toLowerCase();

        const existing = await db.queryOne<{ id: string }>(
          "SELECT id FROM users WHERE email = $1",
          [normalizedEmail]
        );
        if (existing) {
          throw AppError.conflict(
            "An account with this email already exists",
            undefined,
            "EMAIL_EXISTS"
          );
        }

        const now = new Date().toISOString();
        const userId = `usr_${crypto.randomUUID()}`;
        const passwordHash = await bcrypt.hash(input.password, 10);

        let riderId: string | undefined;
        let restaurantId: string | undefined;

        await db.withTransaction(async (tx) => {
          await tx.execute(
            `INSERT INTO users (id, email, password_hash, name, role, created_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [userId, normalizedEmail, passwordHash, input.name.trim(), input.role, now]
          );

          if (input.role === "rider") {
            riderId = `rid_${crypto.randomUUID()}`;
            const hasCoords = input.lat !== undefined && input.lng !== undefined;
            await tx.execute(
              `INSERT INTO riders (id, user_id, capacity, active_orders_count, lat, lng, last_seen_at, is_online, created_at)
               VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8)`,
              [
                riderId,
                userId,
                input.capacity ?? config.DEFAULT_RIDER_CAPACITY,
                input.lat ?? null,
                input.lng ?? null,
                hasCoords ? now : null,
                hasCoords ? 1 : 0,
                now,
              ]
            );
          }

          if (input.role === "restaurant") {
            restaurantId = `rest_${crypto.randomUUID()}`;
            await tx.execute(
              `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, created_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [
                restaurantId,
                userId,
                input.restaurant_name?.trim() || `${input.name.trim()} Kitchen`,
                input.lat ?? 12.9716,
                input.lng ?? 77.5946,
                now,
              ]
            );
          }
        });

        // If rider registered with starting coordinates, warm Redis GEO right away
        if (riderId && input.lat !== undefined && input.lng !== undefined) {
          await cache.updateRiderLocation(
            riderId,
            input.lat,
            input.lng,
            config.RIDER_OFFLINE_AFTER_SECONDS
          );
        }

        const token = signToken(
          {
            sub: userId,
            email: normalizedEmail,
            name: input.name.trim(),
            role: input.role,
            riderId,
            restaurantId,
          },
          config.JWT_SECRET,
          config.JWT_EXPIRES_IN
        );

        res.status(201).json({
          token,
          user: {
            id: userId,
            email: normalizedEmail,
            name: input.name.trim(),
            role: input.role,
            ...(riderId ? { rider_id: riderId } : {}),
            ...(restaurantId ? { restaurant_id: restaurantId } : {}),
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/login",
    validate({ body: loginSchema }),
    async (req, res, next) => {
      try {
        const { email, password } = req.body as z.infer<typeof loginSchema>;
        const normalizedEmail = email.trim().toLowerCase();

        const user = await db.queryOne<UserRow>(
          "SELECT * FROM users WHERE email = $1",
          [normalizedEmail]
        );
        if (!user) {
          throw AppError.unauthorized("Invalid email or password", "INVALID_CREDENTIALS");
        }

        const valid = await bcrypt.compare(password, user.password_hash);
        if (!valid) {
          throw AppError.unauthorized("Invalid email or password", "INVALID_CREDENTIALS");
        }

        let riderId: string | undefined;
        let restaurantId: string | undefined;

        if (user.role === "rider") {
          const r = await db.queryOne<{ id: string }>(
            "SELECT id FROM riders WHERE user_id = $1",
            [user.id]
          );
          riderId = r?.id;
        }
        if (user.role === "restaurant") {
          const rest = await db.queryOne<{ id: string }>(
            "SELECT id FROM restaurants WHERE owner_user_id = $1",
            [user.id]
          );
          restaurantId = rest?.id;
        }

        const token = signToken(
          {
            sub: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            riderId,
            restaurantId,
          },
          config.JWT_SECRET,
          config.JWT_EXPIRES_IN
        );

        res.json({
          token,
          user: {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            ...(riderId ? { rider_id: riderId } : {}),
            ...(restaurantId ? { restaurant_id: restaurantId } : {}),
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get("/me", authenticate, (req, res) => {
    res.json({
      user: {
        id: req.user!.sub,
        email: req.user!.email,
        name: req.user!.name,
        role: req.user!.role,
        ...(req.user!.riderId ? { rider_id: req.user!.riderId } : {}),
        ...(req.user!.restaurantId
          ? { restaurant_id: req.user!.restaurantId }
          : {}),
      },
    });
  });

  return router;
}

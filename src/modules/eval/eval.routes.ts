import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { Router } from "express";
import { z } from "zod";
import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import { signToken } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { AppError } from "../../utils/errors.js";

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).optional(),
});

function jitter(base: number, maxDelta = 0.004): number {
  return base + (Math.random() * 2 - 1) * maxDelta;
}

export function createEvalRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();

  router.post(
    "/actors",
    validate({ body: evalActorsSchema }),
    async (req, res, next) => {
      try {
        if (!config.ENABLE_EVAL_HOOKS) {
          throw AppError.notFound("Eval hooks are disabled", "EVAL_HOOKS_DISABLED");
        }

        const input = req.body as z.infer<typeof evalActorsSchema>;
        const capacity = input.rider_capacity ?? config.DEFAULT_RIDER_CAPACITY;
        const now = new Date().toISOString();
        const passwordHash = await bcrypt.hash("eval-password-not-for-prod", 4);
        const batchTag = crypto.randomBytes(4).toString("hex");

        const ridersOut: Array<{
          id: string;
          token: string;
          capacity: number;
          lat: number;
          lng: number;
        }> = [];
        const restaurantsOut: Array<{ id: string; token: string }> = [];
        const customersOut: Array<{ id: string; token: string }> = [];

        await db.withTransaction(async (tx) => {
          for (let i = 0; i < input.riders; i++) {
            const userId = `usr_r_${crypto.randomUUID()}`;
            const riderId = `rid_${crypto.randomUUID()}`;
            const email = `eval-rider-${batchTag}-${i}@tomato.local`;
            const name = `Eval Rider ${i + 1}`;
            const lat = jitter(input.near.lat);
            const lng = jitter(input.near.lng);

            await tx.execute(
              `INSERT INTO users (id, email, password_hash, name, role, created_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [userId, email, passwordHash, name, "rider", now]
            );
            await tx.execute(
              `INSERT INTO riders (id, user_id, capacity, active_orders_count, lat, lng, last_seen_at, is_online, created_at)
               VALUES ($1, $2, $3, 0, $4, $5, $6, 1, $7)`,
              [riderId, userId, capacity, lat, lng, now, now]
            );

            const token = signToken(
              { sub: userId, email, name, role: "rider", riderId },
              config.JWT_SECRET,
              config.JWT_EXPIRES_IN
            );
            ridersOut.push({ id: riderId, token, capacity, lat, lng });
          }

          for (let i = 0; i < input.restaurants; i++) {
            const userId = `usr_rst_${crypto.randomUUID()}`;
            const restaurantId = `rest_${crypto.randomUUID()}`;
            const email = `eval-restaurant-${batchTag}-${i}@tomato.local`;
            const name = `Eval Restaurant ${i + 1}`;

            await tx.execute(
              `INSERT INTO users (id, email, password_hash, name, role, created_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [userId, email, passwordHash, name, "restaurant", now]
            );
            await tx.execute(
              `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, created_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [
                restaurantId,
                userId,
                name,
                jitter(input.near.lat, 0.002),
                jitter(input.near.lng, 0.002),
                now,
              ]
            );

            const token = signToken(
              { sub: userId, email, name, role: "restaurant", restaurantId },
              config.JWT_SECRET,
              config.JWT_EXPIRES_IN
            );
            restaurantsOut.push({ id: restaurantId, token });
          }

          for (let i = 0; i < input.customers; i++) {
            const userId = `usr_c_${crypto.randomUUID()}`;
            const email = `eval-customer-${batchTag}-${i}@tomato.local`;
            const name = `Eval Customer ${i + 1}`;

            await tx.execute(
              `INSERT INTO users (id, email, password_hash, name, role, created_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [userId, email, passwordHash, name, "customer", now]
            );

            const token = signToken(
              { sub: userId, email, name, role: "customer" },
              config.JWT_SECRET,
              config.JWT_EXPIRES_IN
            );
            customersOut.push({ id: userId, token });
          }
        });

        // Warm Redis GEO index for all newly created riders
        await Promise.all(
          ridersOut.map((r) =>
            cache.updateRiderLocation(
              r.id,
              r.lat,
              r.lng,
              config.RIDER_OFFLINE_AFTER_SECONDS
            )
          )
        );

        res.status(201).json({
          riders: ridersOut.map(({ id, token, capacity: cap }) => ({
            id,
            token,
            capacity: cap,
          })),
          restaurants: restaurantsOut,
          customers: customersOut,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

import { Router } from "express";
import { z } from "zod";
import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import {
  createAuthenticateMiddleware,
  requireRole,
} from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { AppError } from "../../utils/errors.js";

const riderIdParamsSchema = z.object({
  id: z.string().min(1),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export function createRidersRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(config.JWT_SECRET);

  // POST /api/riders/:id/location (M3 — high-frequency GPS ping)
  router.post(
    "/:id/location",
    authenticate,
    requireRole("rider", "admin"),
    validate({ params: riderIdParamsSchema, body: locationBodySchema }),
    async (req, res, next) => {
      try {
        const riderId = req.params.id;
        const { lat, lng } = req.body as z.infer<typeof locationBodySchema>;
        const user = req.user!;

        if (user.role === "rider" && user.riderId !== riderId) {
          throw AppError.forbidden("You can only update your own location");
        }

        const rider = await db.queryOne<{ id: string }>(
          "SELECT id FROM riders WHERE id = $1",
          [riderId]
        );
        if (!rider) {
          throw AppError.notFound("Rider not found", "RIDER_NOT_FOUND");
        }

        const now = new Date().toISOString();

        // 1. Update hot geo index + 60s offline TTL in Redis
        await cache.updateRiderLocation(
          riderId,
          lat,
          lng,
          config.RIDER_OFFLINE_AFTER_SECONDS
        );

        // 2. Persist latest coords & heartbeat timestamp
        await db.execute(
          `UPDATE riders
           SET lat = $1, lng = $2, last_seen_at = $3, is_online = 1
           WHERE id = $4`,
          [lat, lng, now, riderId]
        );

        // 3. Fan out live location to any active orders assigned to this rider
        const activeOrders = await db.query<{ id: string }>(
          `SELECT id FROM orders
           WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
          [riderId]
        );

        await Promise.all(
          activeOrders.map((o) =>
            cache.publish(`order:${o.id}`, {
              type: "rider.location",
              order_id: o.id,
              rider_id: riderId,
              lat,
              lng,
              updated_at: now,
            })
          )
        );

        res.json({
          ok: true,
          rider_id: riderId,
          lat,
          lng,
          is_online: true,
          updated_at: now,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/riders/:id/offers (Exact SPEC.md automated test hook)
  router.get(
    "/:id/offers",
    authenticate,
    requireRole("rider", "admin"),
    validate({ params: riderIdParamsSchema }),
    async (req, res, next) => {
      try {
        const riderId = req.params.id;
        const user = req.user!;

        if (user.role === "rider" && user.riderId !== riderId) {
          throw AppError.forbidden("You can only view your own offers");
        }

        const now = new Date().toISOString();
        const rows = await db.query<{
          id: string;
          order_id: string;
          distance_km: number | null;
          expires_at: string;
        }>(
          `SELECT id, order_id, distance_km, expires_at
           FROM dispatch_offers
           WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > $2
           ORDER BY created_at ASC`,
          [riderId, now]
        );

        res.json({
          offers: rows.map((row) => ({
            offer_id: row.id,
            order_id: row.order_id,
            distance_km: row.distance_km !== null ? Number(row.distance_km) : null,
            expires_at: row.expires_at,
          })),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

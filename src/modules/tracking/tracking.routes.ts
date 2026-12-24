import { Router } from "express";
import { z } from "zod";
import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import { createAuthenticateMiddleware } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import type { OrderStatus } from "../../types/domain.js";
import { AppError } from "../../utils/errors.js";
import { estimateEta } from "./eta.js";

const trackParamsSchema = z.object({
  id: z.string().min(1),
});

interface TrackingOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: string;
  total: number;
  delivery_lat: number;
  delivery_lng: number;
  updated_at: string;
  restaurant_lat: number;
  restaurant_lng: number;
}

interface RiderDbCoords {
  lat: number | null;
  lng: number | null;
  last_seen_at: string | null;
  is_online: number;
}

export interface TrackingSnapshot {
  order_id: string;
  status: OrderStatus;
  payment_status: string;
  total: number;
  rider_id: string | null;
  rider_location: {
    lat: number;
    lng: number;
    updated_at: string | null;
    is_online: boolean;
  } | null;
  restaurant_location: { lat: number; lng: number };
  delivery_location: { lat: number; lng: number };
  eta_minutes: number;
  distance_km: number;
  eta_basis: string;
  updated_at: string;
  trigger_event?: string;
}

const HEARTBEAT_INTERVAL_MS = 15_000;

async function buildSnapshot(
  db: AppDatabase,
  cache: RealtimeCache,
  orderId: string,
  triggerEvent?: string
): Promise<{ row: TrackingOrderRow; snapshot: TrackingSnapshot } | undefined> {
  const row = await db.queryOne<TrackingOrderRow>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status,
            o.payment_status, o.total, o.delivery_lat, o.delivery_lng, o.updated_at,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );
  if (!row) return undefined;

  let riderLocation: TrackingSnapshot["rider_location"] = null;
  let coordsForEta: { lat: number; lng: number } | null = null;

  if (row.rider_id) {
    // Prefer hot Redis location cache; fall back to persisted DB coordinates
    const cachedLoc = await cache.getRiderLocation(row.rider_id);
    if (cachedLoc) {
      riderLocation = {
        lat: cachedLoc.lat,
        lng: cachedLoc.lng,
        updated_at: cachedLoc.updatedAt,
        is_online: true,
      };
      coordsForEta = { lat: cachedLoc.lat, lng: cachedLoc.lng };
    } else {
      const dbLoc = await db.queryOne<RiderDbCoords>(
        "SELECT lat, lng, last_seen_at, is_online FROM riders WHERE id = $1",
        [row.rider_id]
      );
      if (dbLoc && dbLoc.lat !== null && dbLoc.lng !== null) {
        riderLocation = {
          lat: Number(dbLoc.lat),
          lng: Number(dbLoc.lng),
          updated_at: dbLoc.last_seen_at,
          is_online: dbLoc.is_online === 1,
        };
        coordsForEta = { lat: Number(dbLoc.lat), lng: Number(dbLoc.lng) };
      }
    }
  }

  const restaurant = {
    lat: Number(row.restaurant_lat),
    lng: Number(row.restaurant_lng),
  };
  const delivery = {
    lat: Number(row.delivery_lat),
    lng: Number(row.delivery_lng),
  };
  const eta = estimateEta({
    status: row.status,
    restaurant,
    delivery,
    riderLocation: coordsForEta,
  });

  return {
    row,
    snapshot: {
      order_id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      total: Number(row.total),
      rider_id: row.rider_id,
      rider_location: riderLocation,
      restaurant_location: restaurant,
      delivery_location: delivery,
      eta_minutes: eta.eta_minutes,
      distance_km: eta.distance_km,
      eta_basis: eta.basis,
      updated_at: row.updated_at,
      ...(triggerEvent ? { trigger_event: triggerEvent } : {}),
    },
  };
}

export function createTrackingRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(config.JWT_SECRET, {
    allowQueryToken: true,
  });

  // GET /api/orders/:id/track (M5 — Server-Sent Events live tracking stream)
  router.get(
    "/:id/track",
    authenticate,
    validate({ params: trackParamsSchema }),
    async (req, res, next) => {
      try {
        const orderId = req.params.id;
        const initial = await buildSnapshot(db, cache, orderId);
        if (!initial) {
          throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
        }

        const user = req.user!;
        const { row } = initial;
        const isAllowed =
          user.role === "admin" ||
          (user.role === "customer" && row.customer_id === user.sub) ||
          (user.role === "restaurant" &&
            row.restaurant_id === user.restaurantId) ||
          (user.role === "rider" && row.rider_id === user.riderId);

        if (!isAllowed) {
          throw AppError.forbidden("You do not have access to track this order");
        }

        // Open SSE stream
        res.status(200);
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        let seq = 1;
        let closed = false;

        const sendEvent = (eventName: string, data: TrackingSnapshot) => {
          if (closed || res.writableEnded) return;
          res.write(`id: ${seq++}\n`);
          res.write(`event: ${eventName}\n`);
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        };

        // 1. Subscribe before sending initial snapshot so no concurrent update is missed
        const unsubscribe = await cache.subscribe(
          `order:${orderId}`,
          (rawMessage) => {
            if (closed || res.writableEnded) return;
            let triggerType: string | undefined;
            try {
              const parsed = JSON.parse(rawMessage) as { type?: string };
              triggerType = parsed.type;
            } catch {
              triggerType = "unknown";
            }

            void buildSnapshot(db, cache, orderId, triggerType)
              .then((latest) => {
                if (latest && !closed && !res.writableEnded) {
                  sendEvent("update", latest.snapshot);
                }
              })
              .catch((err) => {
                console.error("SSE snapshot refresh error:", err);
              });
          }
        );

        // 2. Push initial full snapshot
        sendEvent("snapshot", initial.snapshot);

        // 3. Keep-alive comment so proxies do not close idle streams
        const heartbeat = setInterval(() => {
          if (closed || res.writableEnded) return;
          res.write(": keep-alive\n\n");
        }, HEARTBEAT_INTERVAL_MS);
        heartbeat.unref();

        // 4. Clean up on client disconnect
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          void unsubscribe().catch(() => {});
        };

        req.on("close", cleanup);
        req.on("aborted", cleanup);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

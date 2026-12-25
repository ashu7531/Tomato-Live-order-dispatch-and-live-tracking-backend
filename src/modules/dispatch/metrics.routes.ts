import { Router } from "express";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import { computeSurgeMultiplier } from "./scoring.js";

export function createDispatchMetricsRouter(
  db: AppDatabase,
  config: AppConfig
): Router {
  const router = Router();

  // GET /api/dispatch/metrics (live surge & fleet utilization snapshot)
  router.get("/metrics", async (_req, res, next) => {
    try {
      const nowIso = new Date().toISOString();
      const offlineCutoffIso = new Date(
        Date.now() - config.RIDER_OFFLINE_AFTER_SECONDS * 1000
      ).toISOString();

      const [readyUnassigned, onlineRiders, pendingOffers, batchedRiders] =
        await Promise.all([
          db.queryOne<{ cnt: string | number }>(
            "SELECT COUNT(*) AS cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL"
          ),
          db.queryOne<{ cnt: string | number }>(
            `SELECT COUNT(*) AS cnt FROM riders
             WHERE is_online = 1 AND last_seen_at > $1 AND active_orders_count < capacity`,
            [offlineCutoffIso]
          ),
          db.queryOne<{ cnt: string | number }>(
            `SELECT COUNT(*) AS cnt FROM dispatch_offers
             WHERE status = 'PENDING' AND expires_at > $1`,
            [nowIso]
          ),
          db.queryOne<{ cnt: string | number }>(
            "SELECT COUNT(*) AS cnt FROM riders WHERE active_orders_count >= 2"
          ),
        ]);

      const readyCount = Number(readyUnassigned?.cnt ?? 0);
      const availableRiders = Number(onlineRiders?.cnt ?? 0);
      const surge = computeSurgeMultiplier(readyCount, availableRiders);

      res.json({
        ready_unassigned_orders: readyCount,
        online_available_riders: availableRiders,
        active_pending_offers: Number(pendingOffers?.cnt ?? 0),
        riders_carrying_batched_orders: Number(batchedRiders?.cnt ?? 0),
        surge_ratio: surge.ratio,
        surge_multiplier: surge.multiplier,
        surge_level: surge.level,
        updated_at: nowIso,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

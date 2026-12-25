import crypto from "node:crypto";
import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import {
  type ActiveOrderLocation,
  computeSurgeMultiplier,
  scoreRiderCandidate,
} from "./scoring.js";

interface DispatchJobRow {
  id: string;
  order_id: string;
  status: string;
  attempts: number;
  next_run_at: string;
}

interface OrderDispatchInfo {
  id: string;
  status: string;
  rider_id: string | null;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

interface RiderDbInfo {
  id: string;
  capacity: number;
  active_orders_count: number;
  last_seen_at: string | null;
  is_online: number;
}

export interface DispatchTickSummary {
  expiredOffers: number;
  offersCreated: number;
  batchedOffersCreated: number;
  jobsRetried: number;
  jobsCompleted: number;
  surgeMultiplier: number;
}

const DEFAULT_POLL_INTERVAL_MS = 500;
const NO_RIDER_RETRY_MS = 2000;
const CLAIM_BATCH_LIMIT = 100;
const MAX_ATTEMPTS = 60;

export class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;

  constructor(
    private readonly db: AppDatabase,
    private readonly cache: RealtimeCache,
    private readonly config: AppConfig
  ) {}

  start(intervalMs = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        console.error("DispatchWorker tick error:", err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Executes one asynchronous dispatch cycle:
   * 1. Marks riders silent > 60s as offline in DB
   * 2. Expires timed-out PENDING offers (> 30s) and re-queues their dispatch jobs
   * 3. Computes live surge multiplier from READY demand vs available riders
   * 4. Claims due PENDING dispatch jobs and scores candidates using distance,
   *    2-order route batching, and surge-aware load balancing
   */
  async tick(): Promise<DispatchTickSummary> {
    if (this.isTicking) {
      return {
        expiredOffers: 0,
        offersCreated: 0,
        batchedOffersCreated: 0,
        jobsRetried: 0,
        jobsCompleted: 0,
        surgeMultiplier: 1.0,
      };
    }
    this.isTicking = true;

    const summary: DispatchTickSummary = {
      expiredOffers: 0,
      offersCreated: 0,
      batchedOffersCreated: 0,
      jobsRetried: 0,
      jobsCompleted: 0,
      surgeMultiplier: 1.0,
    };

    try {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const offlineCutoffIso = new Date(
        nowMs - this.config.RIDER_OFFLINE_AFTER_SECONDS * 1000
      ).toISOString();

      // 1. Mark riders silent for > 60s offline in DB
      await this.db.execute(
        `UPDATE riders
         SET is_online = 0
         WHERE is_online = 1 AND (last_seen_at IS NULL OR last_seen_at <= $1)`,
        [offlineCutoffIso]
      );

      // 2. Expire timed-out offers & immediately re-queue their order's dispatch job
      summary.expiredOffers = await this.db.withTransaction(async (tx) => {
        const expired = await tx.query<{ id: string; order_id: string }>(
          `SELECT id, order_id FROM dispatch_offers
           WHERE status = 'PENDING' AND expires_at <= $1`,
          [nowIso]
        );
        if (expired.length === 0) return 0;

        for (const offer of expired) {
          const updated = await tx.execute(
            `UPDATE dispatch_offers
             SET status = 'EXPIRED', responded_at = $1
             WHERE id = $2 AND status = 'PENDING'`,
            [nowIso, offer.id]
          );
          if (updated.rowCount > 0) {
            await tx.execute(
              `UPDATE dispatch_jobs
               SET status = 'PENDING', next_run_at = $1, updated_at = $1
               WHERE order_id = $2 AND status IN ('PENDING', 'PROCESSING')`,
              [nowIso, offer.order_id]
            );
          }
        }
        return expired.length;
      });

      // 3. Compute live surge multiplier (demand vs supply)
      const readyCountRow = await this.db.queryOne<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL"
      );
      const availRiderRow = await this.db.queryOne<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM riders
         WHERE is_online = 1 AND last_seen_at > $1 AND active_orders_count < capacity`,
        [offlineCutoffIso]
      );
      const surge = computeSurgeMultiplier(
        Number(readyCountRow?.cnt ?? 0),
        Number(availRiderRow?.cnt ?? 0)
      );
      summary.surgeMultiplier = surge.multiplier;

      // 4. Claim due dispatch jobs (uses FOR UPDATE SKIP LOCKED on PostgreSQL)
      const dueJobs = await this.db.withTransaction(async (tx) => {
        const skipLocked =
          this.db.dialect === "postgres" ? " FOR UPDATE SKIP LOCKED" : "";
        const jobs = await tx.query<DispatchJobRow>(
          `SELECT id, order_id, status, attempts, next_run_at
           FROM dispatch_jobs
           WHERE status = 'PENDING' AND next_run_at <= $1
           ORDER BY next_run_at ASC
           LIMIT ${CLAIM_BATCH_LIMIT}${skipLocked}`,
          [nowIso]
        );

        for (const job of jobs) {
          await tx.execute(
            `UPDATE dispatch_jobs
             SET status = 'PROCESSING', attempts = attempts + 1, updated_at = $1
             WHERE id = $2`,
            [nowIso, job.id]
          );
        }
        return jobs;
      });

      // 5. Process each claimed job
      for (const job of dueJobs) {
        try {
          const outcome = await this.processJob(
            job,
            nowMs,
            nowIso,
            offlineCutoffIso,
            surge.multiplier
          );
          if (outcome === "offered" || outcome === "batched") {
            summary.offersCreated++;
            if (outcome === "batched") summary.batchedOffersCreated++;
          } else if (outcome === "completed") {
            summary.jobsCompleted++;
          } else {
            summary.jobsRetried++;
          }
        } catch (err) {
          const retryIso = new Date(Date.now() + NO_RIDER_RETRY_MS).toISOString();
          await this.db.execute(
            `UPDATE dispatch_jobs
             SET status = 'PENDING', next_run_at = $1, last_error = $2, updated_at = $3
             WHERE id = $4`,
            [
              retryIso,
              err instanceof Error ? err.message : String(err),
              new Date().toISOString(),
              job.id,
            ]
          );
          summary.jobsRetried++;
        }
      }

      return summary;
    } finally {
      this.isTicking = false;
    }
  }

  private async processJob(
    job: DispatchJobRow,
    nowMs: number,
    nowIso: string,
    offlineCutoffIso: string,
    surgeMultiplier: number
  ): Promise<"offered" | "batched" | "retry" | "completed"> {
    const order = await this.db.queryOne<OrderDispatchInfo>(
      `SELECT o.id, o.status, o.rider_id,
              o.delivery_lat, o.delivery_lng,
              r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [job.order_id]
    );

    if (!order || order.status !== "READY" || order.rider_id !== null) {
      await this.db.execute(
        `UPDATE dispatch_jobs SET status = $1, updated_at = $2 WHERE id = $3`,
        [order?.rider_id ? "ASSIGNED" : "FAILED", nowIso, job.id]
      );
      return "completed";
    }

    const activeOffer = await this.db.queryOne<{ id: string; expires_at: string }>(
      `SELECT id, expires_at FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at > $2
       LIMIT 1`,
      [order.id, nowIso]
    );
    if (activeOffer) {
      await this.db.execute(
        `UPDATE dispatch_jobs
         SET status = 'PENDING', next_run_at = $1, updated_at = $2
         WHERE id = $3`,
        [activeOffer.expires_at, nowIso, job.id]
      );
      return "retry";
    }

    // Query nearby online riders from Redis GEO (generous pool for scoring & batching)
    const nearby = await this.cache.findNearbyOnlineRiders(
      Number(order.restaurant_lat),
      Number(order.restaurant_lng),
      this.config.DISPATCH_RADIUS_KM,
      120
    );

    const previousOffers = await this.db.query<{ rider_id: string }>(
      "SELECT rider_id FROM dispatch_offers WHERE order_id = $1",
      [order.id]
    );
    const alreadyOffered = new Set(previousOffers.map((o) => o.rider_id));

    const targetOrder = {
      restaurant_lat: Number(order.restaurant_lat),
      restaurant_lng: Number(order.restaurant_lng),
      delivery_lat: Number(order.delivery_lat),
      delivery_lng: Number(order.delivery_lng),
    };

    let best: ReturnType<typeof scoreRiderCandidate> | null = null;

    for (const candidate of nearby) {
      if (alreadyOffered.has(candidate.riderId)) continue;

      const rider = await this.db.queryOne<RiderDbInfo>(
        `SELECT id, capacity, active_orders_count, last_seen_at, is_online
         FROM riders WHERE id = $1`,
        [candidate.riderId]
      );
      if (!rider) continue;
      if (rider.is_online !== 1) continue;
      if (!rider.last_seen_at || rider.last_seen_at <= offlineCutoffIso) continue;
      if (rider.active_orders_count >= rider.capacity) continue;

      // Avoid flooding one rider with more pending offers than remaining bag capacity
      const pendingRow = await this.db.queryOne<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM dispatch_offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > $2`,
        [rider.id, nowIso]
      );
      const pendingOffersCount = Number(pendingRow?.cnt ?? 0);
      if (rider.active_orders_count + pendingOffersCount >= rider.capacity) {
        continue;
      }

      // Check active orders for 2-order route batching
      let activeOrders: ActiveOrderLocation[] = [];
      if (rider.active_orders_count > 0) {
        activeOrders = await this.db.query<ActiveOrderLocation>(
          `SELECT o.id AS order_id, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
                  o.delivery_lat, o.delivery_lng
           FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
          [rider.id]
        );
      }

      const scored = scoreRiderCandidate({
        riderId: rider.id,
        distanceKm: candidate.distanceKm,
        activeOrdersCount: Number(rider.active_orders_count),
        activeOrders,
        targetOrder,
        surgeMultiplier,
      });

      if (!best || scored.effectiveScore < best.effectiveScore) {
        best = scored;
      }
    }

    if (!best) {
      const nextStatus = job.attempts + 1 >= MAX_ATTEMPTS ? "EXHAUSTED" : "PENDING";
      const nextRunAt = new Date(nowMs + NO_RIDER_RETRY_MS).toISOString();
      await this.db.execute(
        `UPDATE dispatch_jobs
         SET status = $1, next_run_at = $2, last_error = 'No eligible rider in radius', updated_at = $3
         WHERE id = $4`,
        [nextStatus, nextRunAt, nowIso, job.id]
      );
      return nextStatus === "EXHAUSTED" ? "completed" : "retry";
    }

    const offerId = `off_${crypto.randomUUID()}`;
    const expiresAtIso = new Date(
      nowMs + this.config.DISPATCH_OFFER_TIMEOUT_SECONDS * 1000
    ).toISOString();

    const created = await this.db.withTransaction(async (tx) => {
      const freshOrder = await tx.queryOne<{ rider_id: string | null; status: string }>(
        "SELECT rider_id, status FROM orders WHERE id = $1",
        [order.id]
      );
      if (!freshOrder || freshOrder.rider_id !== null || freshOrder.status !== "READY") {
        await tx.execute(
          "UPDATE dispatch_jobs SET status = 'ASSIGNED', updated_at = $1 WHERE id = $2",
          [nowIso, job.id]
        );
        return false;
      }

      const existingPending = await tx.queryOne<{ id: string }>(
        "SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > $2",
        [order.id, nowIso]
      );
      if (existingPending) {
        return false;
      }

      await tx.execute(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at, responded_at)
         VALUES ($1, $2, $3, 'PENDING', $4, $5, $6, NULL)`,
        [offerId, order.id, best!.riderId, best!.distanceKm, expiresAtIso, nowIso]
      );

      await tx.execute(
        `UPDATE dispatch_jobs
         SET status = 'PENDING', next_run_at = $1, last_error = NULL, updated_at = $2
         WHERE id = $3`,
        [expiresAtIso, nowIso, job.id]
      );
      return true;
    });

    if (created) {
      await this.cache.publish(`order:${order.id}`, {
        type: "dispatch.offered",
        order_id: order.id,
        rider_id: best.riderId,
        offer_id: offerId,
        batch_compatible: best.batchCompatible,
        surge_multiplier: surgeMultiplier,
        assignment_reason: best.reason,
        expires_at: expiresAtIso,
      });
      return best.batchCompatible ? "batched" : "offered";
    }

    return "completed";
  }
}

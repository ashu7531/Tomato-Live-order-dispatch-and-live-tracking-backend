import crypto from "node:crypto";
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

const acceptParamsSchema = z.object({
  id: z.string().min(1),
  offerId: z.string().min(1),
});

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  expires_at: string;
}

export function createDispatchRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(config.JWT_SECRET);

  /**
   * POST /api/riders/:id/offers/:offerId/accept (M4)
   * Concurrency-safe acceptance:
   * - Atomic rider capacity increment (WHERE active_orders_count < capacity)
   * - Atomic order assignment (WHERE rider_id IS NULL AND status = 'READY')
   * - Guarantees zero double-assignment and never exceeds rider capacity
   */
  router.post(
    "/:id/offers/:offerId/accept",
    authenticate,
    requireRole("rider", "admin"),
    validate({ params: acceptParamsSchema }),
    async (req, res, next) => {
      try {
        const { id: riderId, offerId } = req.params as z.infer<
          typeof acceptParamsSchema
        >;
        const user = req.user!;

        if (user.role === "rider" && user.riderId !== riderId) {
          throw AppError.forbidden("You can only accept your own offers");
        }

        const now = new Date().toISOString();

        const accepted = await db.withTransaction(async (tx) => {
          const lockSuffix = db.dialect === "postgres" ? " FOR UPDATE" : "";

          // 1. Lock & validate the offer
          const offer = await tx.queryOne<OfferRow>(
            `SELECT id, order_id, rider_id, status, expires_at
             FROM dispatch_offers
             WHERE id = $1${lockSuffix}`,
            [offerId]
          );

          if (!offer) {
            throw AppError.notFound("Offer not found", "OFFER_NOT_FOUND");
          }
          if (offer.rider_id !== riderId) {
            throw AppError.forbidden("This offer belongs to a different rider");
          }
          if (offer.status !== "PENDING") {
            throw AppError.conflict(
              `Offer is no longer pending (status: ${offer.status})`,
              { status: offer.status },
              "OFFER_NOT_PENDING"
            );
          }
          if (offer.expires_at <= now) {
            await tx.execute(
              "UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2",
              [now, offer.id]
            );
            throw AppError.conflict("Offer has expired", undefined, "OFFER_EXPIRED");
          }

          // 2. Lock & verify the order is still READY and unassigned
          const order = await tx.queryOne<{
            id: string;
            status: string;
            rider_id: string | null;
          }>(
            `SELECT id, status, rider_id FROM orders WHERE id = $1${lockSuffix}`,
            [offer.order_id]
          );
          if (!order) {
            throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
          }
          if (order.status !== "READY") {
            throw AppError.conflict(
              `Order is not READY for assignment (status: ${order.status})`,
              { status: order.status },
              "ORDER_NOT_READY"
            );
          }
          if (order.rider_id !== null) {
            throw AppError.conflict(
              "Order has already been assigned to another rider",
              { rider_id: order.rider_id },
              "ORDER_ALREADY_ASSIGNED"
            );
          }

          // 3. Conditional rider capacity increment (never exceed rider.capacity)
          const capUpdate = await tx.execute(
            `UPDATE riders
             SET active_orders_count = active_orders_count + 1
             WHERE id = $1 AND active_orders_count < capacity`,
            [riderId]
          );
          if (capUpdate.rowCount === 0) {
            throw AppError.conflict(
              "Rider has reached maximum order capacity",
              undefined,
              "RIDER_AT_CAPACITY"
            );
          }

          // 4. Conditional order assignment (zero double-assignment guarantee)
          const assignUpdate = await tx.execute(
            `UPDATE orders
             SET rider_id = $1, updated_at = $2
             WHERE id = $3 AND rider_id IS NULL AND status = 'READY'`,
            [riderId, now, order.id]
          );
          if (assignUpdate.rowCount === 0) {
            // Throwing rolls back the capacity increment atomically
            throw AppError.conflict(
              "Order has already been assigned to another rider",
              undefined,
              "ORDER_ALREADY_ASSIGNED"
            );
          }

          // 5. Mark offer ACCEPTED & supersede any other pending offers for this order
          await tx.execute(
            `UPDATE dispatch_offers
             SET status = 'ACCEPTED', responded_at = $1
             WHERE id = $2`,
            [now, offer.id]
          );
          await tx.execute(
            `UPDATE dispatch_offers
             SET status = 'SUPERSEDED', responded_at = $1
             WHERE order_id = $2 AND id <> $3 AND status = 'PENDING'`,
            [now, order.id, offer.id]
          );

          // 6. Mark dispatch job ASSIGNED & write audit log
          await tx.execute(
            `UPDATE dispatch_jobs
             SET status = 'ASSIGNED', updated_at = $1
             WHERE order_id = $2`,
            [now, order.id]
          );
          await tx.execute(
            `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
             VALUES ($1, $2, 'READY', 'READY', $3, $4, $5, $6)`,
            [
              `evt_${crypto.randomUUID()}`,
              order.id,
              user.sub,
              user.role,
              `Assigned to rider ${riderId}`,
              now,
            ]
          );

          const riderAfter = await tx.queryOne<{
            active_orders_count: number;
            capacity: number;
          }>(
            "SELECT active_orders_count, capacity FROM riders WHERE id = $1",
            [riderId]
          );

          return {
            order_id: order.id,
            offer_id: offer.id,
            rider_id: riderId,
            active_orders_count: riderAfter?.active_orders_count ?? 1,
            capacity: riderAfter?.capacity ?? 1,
          };
        });

        await cache.publish(`order:${accepted.order_id}`, {
          type: "order.assigned",
          order_id: accepted.order_id,
          rider_id: accepted.rider_id,
          updated_at: now,
        });

        res.json({
          ok: true,
          ...accepted,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

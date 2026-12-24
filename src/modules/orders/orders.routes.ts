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
import { ORDER_STATUSES, type OrderStatus } from "../../types/domain.js";
import { AppError } from "../../utils/errors.js";
import {
  assertLegalTransition,
  assertRoleCanTransition,
  formatOrder,
  type OrderEventRow,
  type OrderRow,
} from "./orderStateMachine.js";

const orderItemSchema = z.object({
  name: z.string().min(1).max(160),
  quantity: z.number().int().min(1).max(100),
  price: z.number().nonnegative(),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(orderItemSchema).min(1).max(100),
  total: z.number().nonnegative().optional(),
  currency: z.string().length(3).default("INR"),
  delivery: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
});

const orderIdParamsSchema = z.object({
  id: z.string().min(1),
});

const updateStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  note: z.string().max(300).optional(),
});

export function createOrdersRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(config.JWT_SECRET);

  // POST /api/orders (idempotent via Idempotency-Key header)
  router.post(
    "/",
    authenticate,
    requireRole("customer", "admin"),
    validate({ body: createOrderSchema }),
    async (req, res, next) => {
      try {
        const input = req.body as z.infer<typeof createOrderSchema>;
        const rawIdemKey = req.headers["idempotency-key"];
        const idempotencyKey =
          typeof rawIdemKey === "string" && rawIdemKey.trim().length > 0
            ? rawIdemKey.trim()
            : null;

        // If caller retries with the same Idempotency-Key, return the existing order
        if (idempotencyKey) {
          const existing = await db.queryOne<OrderRow>(
            "SELECT * FROM orders WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (existing) {
            res.status(200).json(formatOrder(existing));
            return;
          }
        }

        const restaurant = await db.queryOne<{ id: string }>(
          "SELECT id FROM restaurants WHERE id = $1",
          [input.restaurant_id]
        );
        if (!restaurant) {
          throw AppError.notFound("Restaurant not found", "RESTAURANT_NOT_FOUND");
        }

        const computedTotal = input.items.reduce(
          (sum, item) => sum + item.price * item.quantity,
          0
        );
        const total = Number((input.total ?? computedTotal).toFixed(2));
        const now = new Date().toISOString();
        const orderId = `ord_${crypto.randomUUID()}`;
        const eventId = `evt_${crypto.randomUUID()}`;

        const created = await db.withTransaction(async (tx) => {
          // Double-check idempotency inside transaction against concurrent duplicate requests
          if (idempotencyKey) {
            const existing = await tx.queryOne<OrderRow>(
              "SELECT * FROM orders WHERE idempotency_key = $1",
              [idempotencyKey]
            );
            if (existing) {
              return { row: existing, isDuplicate: true };
            }
          }

          await tx.execute(
            `INSERT INTO orders (
               id, customer_id, restaurant_id, rider_id, status, total, currency,
               items_json, delivery_lat, delivery_lng, payment_status, idempotency_key,
               created_at, updated_at
             ) VALUES ($1, $2, $3, NULL, 'PLACED', $4, $5, $6, $7, $8, 'PENDING', $9, $10, $11)`,
            [
              orderId,
              req.user!.sub,
              input.restaurant_id,
              total,
              input.currency.toUpperCase(),
              JSON.stringify(input.items),
              input.delivery.lat,
              input.delivery.lng,
              idempotencyKey,
              now,
              now,
            ]
          );

          await tx.execute(
            `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
             VALUES ($1, $2, NULL, 'PLACED', $3, $4, 'Order placed', $5)`,
            [eventId, orderId, req.user!.sub, req.user!.role, now]
          );

          const row = await tx.queryOne<OrderRow>(
            "SELECT * FROM orders WHERE id = $1",
            [orderId]
          );
          return { row: row!, isDuplicate: false };
        });

        await cache.publish(`order:${created.row.id}`, {
          type: "order.status",
          order_id: created.row.id,
          status: created.row.status,
          updated_at: created.row.updated_at,
        });

        res
          .status(created.isDuplicate ? 200 : 201)
          .json(formatOrder(created.row));
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/orders/:id
  router.get(
    "/:id",
    authenticate,
    validate({ params: orderIdParamsSchema }),
    async (req, res, next) => {
      try {
        const order = await db.queryOne<OrderRow>(
          "SELECT * FROM orders WHERE id = $1",
          [req.params.id]
        );
        if (!order) {
          throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
        }

        // Ownership guard (admin can view any order)
        const user = req.user!;
        const isAllowed =
          user.role === "admin" ||
          (user.role === "customer" && order.customer_id === user.sub) ||
          (user.role === "restaurant" &&
            order.restaurant_id === user.restaurantId) ||
          (user.role === "rider" && order.rider_id === user.riderId);

        if (!isAllowed) {
          throw AppError.forbidden("You do not have access to this order");
        }

        const events = await db.query<OrderEventRow>(
          "SELECT * FROM order_events WHERE order_id = $1 ORDER BY created_at ASC",
          [order.id]
        );

        res.json(formatOrder(order, events));
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/orders/:id/status
  router.post(
    "/:id/status",
    authenticate,
    validate({ params: orderIdParamsSchema, body: updateStatusSchema }),
    async (req, res, next) => {
      try {
        const orderId = req.params.id;
        const { status: nextStatus, note } = req.body as z.infer<
          typeof updateStatusSchema
        >;
        const user = req.user!;
        const now = new Date().toISOString();

        const updatedOrder = await db.withTransaction(async (tx) => {
          const lockSuffix = db.dialect === "postgres" ? " FOR UPDATE" : "";
          const order = await tx.queryOne<OrderRow>(
            `SELECT * FROM orders WHERE id = $1${lockSuffix}`,
            [orderId]
          );
          if (!order) {
            throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
          }

          // Check role & resource ownership
          assertRoleCanTransition(user.role, nextStatus as OrderStatus);
          if (user.role === "customer" && order.customer_id !== user.sub) {
            throw AppError.forbidden("You can only cancel your own order");
          }
          if (
            user.role === "restaurant" &&
            order.restaurant_id !== user.restaurantId
          ) {
            throw AppError.forbidden("You can only update your own restaurant's orders");
          }
          if (user.role === "rider" && order.rider_id !== user.riderId) {
            throw AppError.forbidden("Only the assigned rider can update this order");
          }

          // Customers can only cancel while PLACED
          if (
            user.role === "customer" &&
            nextStatus === "CANCELLED" &&
            order.status !== "PLACED"
          ) {
            throw AppError.conflict(
              "Customers can only cancel an order while it is PLACED",
              { current_status: order.status },
              "INVALID_STATE_TRANSITION"
            );
          }

          // Enforce strict state machine transitions
          assertLegalTransition(order.status, nextStatus as OrderStatus);

          // M6: Accept order ONLY after payment has succeeded
          if (nextStatus === "ACCEPTED" && order.payment_status !== "SUCCEEDED") {
            throw AppError.conflict(
              "Order cannot be ACCEPTED until payment has succeeded",
              { payment_status: order.payment_status },
              "PAYMENT_REQUIRED"
            );
          }

          await tx.execute(
            "UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3",
            [nextStatus, now, order.id]
          );

          await tx.execute(
            `INSERT INTO order_events (id, order_id, from_status, to_status, actor_id, actor_role, note, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              `evt_${crypto.randomUUID()}`,
              order.id,
              order.status,
              nextStatus,
              user.sub,
              user.role,
              note ?? null,
              now,
            ]
          );

          // M4 Outbox pattern: when order becomes READY, atomically enqueue an async dispatch job
          if (nextStatus === "READY") {
            const existingJob = await tx.queryOne<{ id: string }>(
              "SELECT id FROM dispatch_jobs WHERE order_id = $1",
              [order.id]
            );
            if (!existingJob) {
              await tx.execute(
                `INSERT INTO dispatch_jobs (id, order_id, status, attempts, next_run_at, last_error, created_at, updated_at)
                 VALUES ($1, $2, 'PENDING', 0, $3, NULL, $4, $5)`,
                [`job_${crypto.randomUUID()}`, order.id, now, now, now]
              );
            }
          }

          // Release rider capacity slot when order finishes or is cancelled after assignment
          if (
            order.rider_id &&
            (nextStatus === "DELIVERED" || nextStatus === "CANCELLED")
          ) {
            await tx.execute(
              `UPDATE riders
               SET active_orders_count = CASE WHEN active_orders_count > 0 THEN active_orders_count - 1 ELSE 0 END
               WHERE id = $1`,
              [order.rider_id]
            );
          }

          const refreshed = await tx.queryOne<OrderRow>(
            "SELECT * FROM orders WHERE id = $1",
            [order.id]
          );
          return refreshed!;
        });

        await cache.publish(`order:${updatedOrder.id}`, {
          type: "order.status",
          order_id: updatedOrder.id,
          status: updatedOrder.status,
          updated_at: updatedOrder.updated_at,
        });

        res.json(formatOrder(updatedOrder));
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

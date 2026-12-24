import crypto from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import { AppError } from "../../utils/errors.js";

const paymentWebhookSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["payment.succeeded", "payment.failed"]),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative(),
  }),
});

interface ParsedSignature {
  timestamp: number;
  v1: string;
}

function parseSignatureHeader(header: string | undefined): ParsedSignature {
  if (!header) {
    throw AppError.unauthorized("Missing X-Signature header", "INVALID_SIGNATURE");
  }

  const parts = header.split(",").map((p) => p.trim());
  let timestampStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t") timestampStr = val;
    if (key === "v1") v1 = val;
  }

  if (!timestampStr || !v1 || !/^\d+$/.test(timestampStr) || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    throw AppError.unauthorized(
      "Malformed X-Signature header; expected t=<unix>,v1=<hex>",
      "INVALID_SIGNATURE"
    );
  }

  return {
    timestamp: Number(timestampStr),
    v1: v1.toLowerCase(),
  };
}

function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  toleranceSeconds: number
): void {
  const { timestamp, v1 } = parseSignatureHeader(header);

  // Replay protection: reject timestamps outside allowed clock window
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw AppError.unauthorized(
      "Webhook signature timestamp is outside the allowed tolerance window",
      "REPLAY_DETECTED"
    );
  }

  const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(signedPayload)
    .digest("hex");

  const actualBuf = Buffer.from(v1, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (
    actualBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(actualBuf, expectedBuf)
  ) {
    throw AppError.unauthorized(
      "Invalid webhook HMAC signature",
      "INVALID_SIGNATURE"
    );
  }
}

export function createPaymentsRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();

  // POST /api/payments/webhook
  router.post("/webhook", async (req: Request, res, next) => {
    try {
      const rawBody =
        (req as Request & { rawBody?: Buffer }).rawBody ??
        Buffer.from(JSON.stringify(req.body ?? {}), "utf8");

      // 1. Verify HMAC-SHA256 signature & replay window
      verifyWebhookSignature(
        rawBody,
        req.headers["x-signature"] as string | undefined,
        config.PAYMENT_WEBHOOK_SECRET,
        config.PAYMENT_WEBHOOK_TOLERANCE_SECONDS
      );

      // 2. Validate payload structure
      const parsed = paymentWebhookSchema.safeParse(req.body);
      if (!parsed.success) {
        throw AppError.badRequest(
          "Invalid payment webhook payload",
          parsed.error.flatten(),
          "VALIDATION_ERROR"
        );
      }

      const event = parsed.data;
      const now = new Date().toISOString();
      const targetPaymentStatus =
        event.type === "payment.succeeded" ? "SUCCEEDED" : "FAILED";

      // 3. Process idempotently inside a transaction
      const result = await db.withTransaction(async (tx) => {
        const existingEvent = await tx.queryOne<{
          id: string;
          order_id: string;
          status: string;
        }>("SELECT id, order_id, status FROM payments WHERE event_id = $1", [
          event.id,
        ]);

        if (existingEvent) {
          return {
            idempotent: true,
            order_id: existingEvent.order_id,
            payment_status: existingEvent.status,
          };
        }

        const order = await tx.queryOne<{
          id: string;
          total: number;
          payment_status: string;
        }>("SELECT id, total, payment_status FROM orders WHERE id = $1", [
          event.data.order_id,
        ]);

        if (!order) {
          throw AppError.notFound("Order not found for payment webhook", "ORDER_NOT_FOUND");
        }

        if (
          event.type === "payment.succeeded" &&
          Math.abs(Number(order.total) - event.data.amount) > 0.01
        ) {
          throw AppError.conflict(
            "Payment amount does not match order total",
            { expected: Number(order.total), received: event.data.amount },
            "AMOUNT_MISMATCH"
          );
        }

        await tx.execute(
          `INSERT INTO payments (id, event_id, order_id, amount, status, raw_payload, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            `pay_${crypto.randomUUID()}`,
            event.id,
            order.id,
            event.data.amount,
            targetPaymentStatus,
            rawBody.toString("utf8"),
            now,
          ]
        );

        await tx.execute(
          "UPDATE orders SET payment_status = $1, updated_at = $2 WHERE id = $3",
          [targetPaymentStatus, now, order.id]
        );

        return {
          idempotent: false,
          order_id: order.id,
          payment_status: targetPaymentStatus,
        };
      });

      if (!result.idempotent) {
        await cache.publish(`order:${result.order_id}`, {
          type: "order.payment",
          order_id: result.order_id,
          payment_status: result.payment_status,
          updated_at: now,
        });
      }

      res.status(200).json({
        ok: true,
        event_id: event.id,
        order_id: result.order_id,
        payment_status: result.payment_status,
        idempotent: result.idempotent,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

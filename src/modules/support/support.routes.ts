import { Router } from "express";
import { z } from "zod";
import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import { createAuthenticateMiddleware } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { AppError } from "../../utils/errors.js";
import { answerSupportQuestion, extractOrderId } from "./supportService.js";

const askSupportSchema = z.object({
  order_id: z.string().min(1).optional(),
  question: z.string().min(1).max(1000).optional(),
  message: z.string().min(1).max(1000).optional(),
});

export function createSupportRouter(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(config.JWT_SECRET);

  // POST /api/support/ask (M7 — grounded AI support with DB tool calls & delay classification)
  router.post(
    "/ask",
    authenticate,
    validate({ body: askSupportSchema }),
    async (req, res, next) => {
      try {
        const input = req.body as z.infer<typeof askSupportSchema>;
        const question = (input.question ?? input.message ?? "").trim();
        if (!question) {
          throw AppError.badRequest(
            "Provide a 'question' field (e.g. 'Where is my order?')",
            undefined,
            "VALIDATION_ERROR"
          );
        }

        const orderId = extractOrderId(input.order_id, question);
        if (!orderId) {
          throw AppError.badRequest(
            "Provide 'order_id' or include the order id (ord_...) in your question",
            undefined,
            "ORDER_ID_REQUIRED"
          );
        }

        const result = await answerSupportQuestion(
          db,
          cache,
          config,
          req.user!,
          orderId,
          question
        );

        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

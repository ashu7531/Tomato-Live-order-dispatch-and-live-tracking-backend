import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { createRealtimeCache, type RealtimeCache } from "./cache/redis.js";
import { type AppConfig, loadConfig } from "./config/env.js";
import { type AppDatabase, createDatabase } from "./db/database.js";
import { buildOpenApiSpec } from "./docs/openapi.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { createRateLimiter } from "./middleware/rateLimit.js";
import { createAuthRouter } from "./modules/auth/auth.routes.js";
import { createDispatchRouter } from "./modules/dispatch/dispatch.routes.js";
import { DispatchWorker } from "./modules/dispatch/dispatchWorker.js";
import { createDispatchMetricsRouter } from "./modules/dispatch/metrics.routes.js";
import { createEvalRouter } from "./modules/eval/eval.routes.js";
import { createOrdersRouter } from "./modules/orders/orders.routes.js";
import { createPaymentsRouter } from "./modules/payments/payments.routes.js";
import { createRidersRouter } from "./modules/riders/riders.routes.js";
import { createSupportRouter } from "./modules/support/support.routes.js";
import { createTrackingRouter } from "./modules/tracking/tracking.routes.js";

export interface AppInstance {
  app: Express;
  db: AppDatabase;
  cache: RealtimeCache;
  worker: DispatchWorker;
  config: AppConfig;
  close: () => Promise<void>;
}

export async function createApp(
  envOverrides: Partial<Record<string, string>> = {}
): Promise<AppInstance> {
  const config = loadConfig(envOverrides);
  const db = await createDatabase(config);
  const cache = createRealtimeCache(config);
  const worker = new DispatchWorker(db, cache, config);
  const app = express();

  app.use(
    helmet({
      // Allow Swagger UI inline scripts/styles on /docs
      contentSecurityPolicy: false,
    })
  );
  app.use(cors());

  // Preserve rawBody for HMAC webhook signature verification
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );

  // Rate limiting (skips /health and /docs)
  app.use(
    createRateLimiter({
      enabled: config.RATE_LIMIT_ENABLED,
      windowSeconds: config.RATE_LIMIT_WINDOW_SECONDS,
      maxRequests: config.RATE_LIMIT_MAX_REQUESTS,
    })
  );

  // Root endpoint (friendly landing JSON for browsers opening the base URL)
  app.get("/", (_req, res) => {
    res.json({
      service: "tomato-live-backend",
      status: "ok",
      version: "1.0.0",
      docs: "/docs",
      openapi: "/docs.json",
      health: "/health",
      metrics: "/api/dispatch/metrics",
    });
  });

  // Health endpoint (reports DB + Redis connectivity)
  app.get("/health", async (_req, res) => {
    const [dbOk, cacheOk] = await Promise.all([db.ping(), cache.ping()]);
    const healthy = dbOk && cacheOk;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "degraded",
      service: "tomato-live-backend",
      dependencies: {
        database: { engine: db.dialect, ok: dbOk },
        cache: { engine: cache.mode, ok: cacheOk },
      },
      timestamp: new Date().toISOString(),
    });
  });

  // OpenAPI JSON & Swagger UI at /docs
  const openApiSpec = buildOpenApiSpec();
  app.get("/docs.json", (_req, res) => {
    res.json(openApiSpec);
  });
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // API routes
  app.use("/api/auth", createAuthRouter(db, cache, config));
  app.use("/api/eval", createEvalRouter(db, cache, config));
  app.use("/api/orders", createTrackingRouter(db, cache, config));
  app.use("/api/orders", createOrdersRouter(db, cache, config));
  app.use("/api/payments", createPaymentsRouter(db, cache, config));
  app.use("/api/riders", createRidersRouter(db, cache, config));
  app.use("/api/riders", createDispatchRouter(db, cache, config));
  app.use("/api/dispatch", createDispatchMetricsRouter(db, config));
  app.use("/api/support", createSupportRouter(db, cache, config));

  // 404 & global error handler
  app.use(notFoundHandler);
  app.use(errorHandler);

  return {
    app,
    db,
    cache,
    worker,
    config,
    close: async () => {
      worker.stop();
      await Promise.allSettled([cache.close(), db.close()]);
    },
  };
}

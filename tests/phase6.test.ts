import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { runSimulation } from "../scripts/simulate.js";
import { createApp } from "../src/app.js";
import {
  computeSurgeMultiplier,
  scoreRiderCandidate,
} from "../src/modules/dispatch/scoring.js";

const WEBHOOK_SECRET = "whsec_aiopen_r2_test";

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${sig}`;
}

async function startTestServer(envOverrides: Partial<Record<string, string>> = {}) {
  const instance = await createApp({
    NODE_ENV: "test",
    DATABASE_URL: "",
    REDIS_URL: "",
    DB_PATH: ":memory:",
    JWT_SECRET: "test-jwt-secret-key-12345",
    ENABLE_EVAL_HOOKS: "true",
    PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    DISPATCH_RADIUS_KM: "10",
    DISPATCH_OFFER_TIMEOUT_SECONDS: "30",
    RIDER_OFFLINE_AFTER_SECONDS: "60",
    ...envOverrides,
  });

  const server = await new Promise<Server>((resolve) => {
    const s = instance.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric server port");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    instance,
    stop: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      await instance.close();
    },
  };
}

describe("Phase 6 — Load Simulator (G2) & Bonus Features (Batching, Surge, Rate Limiting)", () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>>;

  before(async () => {
    ctx = await startTestServer();
  });

  after(async () => {
    await ctx.stop();
  });

  it("Bonus #1: route batching prioritizes a compatible 2nd order on the same route and penalizes opposite routes", async () => {
    // Unit-check scoring directly first
    const sameRoute = scoreRiderCandidate({
      riderId: "r_busy_same",
      distanceKm: 0.9,
      activeOrdersCount: 1,
      activeOrders: [
        {
          order_id: "ord_a",
          restaurant_lat: 12.9716,
          restaurant_lng: 77.5946,
          delivery_lat: 12.99,
          delivery_lng: 77.5946,
        },
      ],
      targetOrder: {
        restaurant_lat: 12.972,
        restaurant_lng: 77.5948,
        delivery_lat: 12.995,
        delivery_lng: 77.595,
      },
      surgeMultiplier: 1.0,
    });
    const idleNearby = scoreRiderCandidate({
      riderId: "r_idle",
      distanceKm: 0.7,
      activeOrdersCount: 0,
      activeOrders: [],
      targetOrder: {
        restaurant_lat: 12.972,
        restaurant_lng: 77.5948,
        delivery_lat: 12.995,
        delivery_lng: 77.595,
      },
      surgeMultiplier: 1.0,
    });
    assert.equal(sameRoute.batchCompatible, true);
    assert.ok(sameRoute.effectiveScore < idleNearby.effectiveScore);

    // Opposite-direction delivery must be penalized
    const oppositeRoute = scoreRiderCandidate({
      riderId: "r_busy_opp",
      distanceKm: 0.5,
      activeOrdersCount: 1,
      activeOrders: [
        {
          order_id: "ord_south",
          restaurant_lat: 12.9716,
          restaurant_lng: 77.5946,
          delivery_lat: 12.91, // Far south
          delivery_lng: 77.5946,
        },
      ],
      targetOrder: {
        restaurant_lat: 12.972,
        restaurant_lng: 77.5948,
        delivery_lat: 13.02, // Far north
        delivery_lng: 77.5948,
      },
      surgeMultiplier: 1.5,
    });
    assert.equal(oppositeRoute.batchCompatible, false);
    assert.ok(oppositeRoute.effectiveScore > idleNearby.effectiveScore);
  });

  it("Bonus #2: surge multiplier scales with demand/supply and GET /api/dispatch/metrics exposes live state", async () => {
    assert.equal(computeSurgeMultiplier(0, 10).multiplier, 1.0);
    assert.equal(computeSurgeMultiplier(10, 10).multiplier, 1.0);
    assert.equal(computeSurgeMultiplier(15, 10).multiplier, 1.25);
    assert.equal(computeSurgeMultiplier(25, 10).multiplier, 1.5);
    assert.equal(computeSurgeMultiplier(40, 10).multiplier, 2.0);
    assert.equal(computeSurgeMultiplier(5, 0).multiplier, 2.0);

    const res = await fetch(`${ctx.baseUrl}/api/dispatch/metrics`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ready_unassigned_orders: number;
      online_available_riders: number;
      surge_multiplier: number;
      surge_level: string;
    };
    assert.equal(typeof body.ready_unassigned_orders, "number");
    assert.equal(typeof body.online_available_riders, "number");
    assert.equal(typeof body.surge_multiplier, "number");
    assert.ok(body.surge_level);
  });

  it("Bonus #3: rate limiter enforces 429 RATE_LIMIT_EXCEEDED while exempting /health", async () => {
    const limited = await startTestServer({
      RATE_LIMIT_ENABLED: "true",
      RATE_LIMIT_WINDOW_SECONDS: "60",
      RATE_LIMIT_MAX_REQUESTS: "4",
    });
    try {
      for (let i = 0; i < 4; i++) {
        const res = await fetch(`${limited.baseUrl}/api/dispatch/metrics`);
        assert.equal(res.status, 200);
        assert.ok(res.headers.get("x-ratelimit-limit"));
      }

      const blocked = await fetch(`${limited.baseUrl}/api/dispatch/metrics`);
      assert.equal(blocked.status, 429);
      assert.ok(blocked.headers.get("retry-after"));
      const errBody = (await blocked.json()) as { error: { code: string } };
      assert.equal(errBody.error.code, "RATE_LIMIT_EXCEEDED");

      // /health stays accessible even while rate-limited
      const health = await fetch(`${limited.baseUrl}/health`);
      assert.equal(health.status, 200);
    } finally {
      await limited.stop();
    }
  });

  it("G2: mini load simulation delivers all orders with zero double-assignment and zero capacity violations", async () => {
    const report = await runSimulation({
      riders: 20,
      orders: 40,
      restaurants: 4,
      customers: 10,
      riderCapacity: 2,
      maxDurationSeconds: 60,
    });
    assert.equal(report.passed, true);
    assert.equal(report.orders_delivered, 40);
    assert.equal(report.double_assignments, 0);
    assert.equal(report.capacity_violations, 0);
    assert.ok(report.peak_active_per_rider <= 2);
  });
});

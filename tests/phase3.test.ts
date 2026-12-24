import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";

const WEBHOOK_SECRET = "whsec_aiopen_r2_test";

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${sig}`;
}

async function startTestServer() {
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

async function createReadyOrder(
  baseUrl: string,
  customerToken: string,
  restaurantId: string,
  restaurantToken: string,
  idemKey: string
): Promise<string> {
  const createRes = await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${customerToken}`,
      "Idempotency-Key": idemKey,
    },
    body: JSON.stringify({
      restaurant_id: restaurantId,
      items: [{ name: "Biryani", quantity: 1, price: 200 }],
      delivery: { lat: 12.98, lng: 77.6 },
    }),
  });
  assert.equal(createRes.status, 201);
  const order = (await createRes.json()) as { id: string; total: number };

  const payBody = JSON.stringify({
    id: `pay_evt_${idemKey}`,
    type: "payment.succeeded",
    data: { order_id: order.id, amount: order.total },
  });
  const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": signWebhook(payBody),
    },
    body: payBody,
  });
  assert.equal(payRes.status, 200);

  const acceptRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${restaurantToken}`,
    },
    body: JSON.stringify({ status: "ACCEPTED" }),
  });
  assert.equal(acceptRes.status, 200);

  const readyRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${restaurantToken}`,
    },
    body: JSON.stringify({ status: "READY" }),
  });
  assert.equal(readyRes.status, 200);

  return order.id;
}

describe("Phase 3 — Rider Locations (M3), Async Dispatch (M4) & Race Conditions (G1)", () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>>;

  before(async () => {
    ctx = await startTestServer();
  });

  after(async () => {
    await ctx.stop();
  });

  it("offers READY orders to nearest online rider, skips silent (>60s) riders, and re-offers after 30s expiry", async () => {
    const actorsRes = await fetch(`${ctx.baseUrl}/api/eval/actors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        riders: 3,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const [offlineRider, nearRider, farRider] = actors.riders;
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    // Pin restaurant exactly at (12.9716, 77.5946)
    await ctx.instance.db.execute(
      "UPDATE restaurants SET lat = $1, lng = $2 WHERE id = $3",
      [12.9716, 77.5946, rest.id]
    );

    // Position riders deterministically via HTTP location endpoint
    for (const [rider, lat, lng] of [
      [offlineRider, 12.9717, 77.5947], // closest, but we'll mark silent > 60s
      [nearRider, 12.973, 77.596], // ~0.2 km away (online)
      [farRider, 12.99, 77.61], // ~2.6 km away (online)
    ] as const) {
      const locRes = await fetch(
        `${ctx.baseUrl}/api/riders/${rider.id}/location`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify({ lat, lng }),
        }
      );
      assert.equal(locRes.status, 200);
    }

    // Simulate offlineRider silent for 90 seconds
    const staleIso = new Date(Date.now() - 90_000).toISOString();
    await ctx.instance.db.execute(
      "UPDATE riders SET last_seen_at = $1 WHERE id = $2",
      [staleIso, offlineRider.id]
    );

    const orderId = await createReadyOrder(
      ctx.baseUrl,
      cust.token,
      rest.id,
      rest.token,
      "p3-nearest-1"
    );

    // Must NOT assign synchronously inside HTTP handler
    const beforeTickRes = await fetch(`${ctx.baseUrl}/api/orders/${orderId}`, {
      headers: { Authorization: `Bearer ${cust.token}` },
    });
    const beforeTick = (await beforeTickRes.json()) as { rider_id: string | null };
    assert.equal(beforeTick.rider_id, null);

    // Run async dispatch worker ticks concurrently -> still only 1 offer created
    await Promise.all([
      ctx.instance.worker.tick(),
      ctx.instance.worker.tick(),
      ctx.instance.worker.tick(),
    ]);

    // Offline rider must have 0 offers
    const offOffers = (await (
      await fetch(`${ctx.baseUrl}/api/riders/${offlineRider.id}/offers`, {
        headers: { Authorization: `Bearer ${offlineRider.token}` },
      })
    ).json()) as { offers: Array<{ offer_id: string; order_id: string }> };
    assert.equal(offOffers.offers.length, 0);

    // Nearest online rider must receive the offer
    const nearOffers = (await (
      await fetch(`${ctx.baseUrl}/api/riders/${nearRider.id}/offers`, {
        headers: { Authorization: `Bearer ${nearRider.token}` },
      })
    ).json()) as { offers: Array<{ offer_id: string; order_id: string }> };
    assert.equal(nearOffers.offers.length, 1);
    assert.equal(nearOffers.offers[0].order_id, orderId);

    // Simulate 30-second timeout passing without nearRider accepting
    const expiredIso = new Date(Date.now() - 5_000).toISOString();
    await ctx.instance.db.execute(
      "UPDATE dispatch_offers SET expires_at = $1 WHERE id = $2",
      [expiredIso, nearOffers.offers[0].offer_id]
    );

    // Next worker tick expires nearRider's offer and re-offers to farRider
    await ctx.instance.worker.tick();

    const farOffers = (await (
      await fetch(`${ctx.baseUrl}/api/riders/${farRider.id}/offers`, {
        headers: { Authorization: `Bearer ${farRider.token}` },
      })
    ).json()) as { offers: Array<{ offer_id: string; order_id: string }> };
    assert.equal(farOffers.offers.length, 1);
    assert.equal(farOffers.offers[0].order_id, orderId);

    // Far rider accepts -> order assigned & lifecycle completes to DELIVERED
    const acceptRes = await fetch(
      `${ctx.baseUrl}/api/riders/${farRider.id}/offers/${farOffers.offers[0].offer_id}/accept`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${farRider.token}` },
      }
    );
    assert.equal(acceptRes.status, 200);

    const pickupRes = await fetch(`${ctx.baseUrl}/api/orders/${orderId}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${farRider.token}`,
      },
      body: JSON.stringify({ status: "PICKED_UP" }),
    });
    assert.equal(pickupRes.status, 200);

    const deliveredRes = await fetch(
      `${ctx.baseUrl}/api/orders/${orderId}/status`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${farRider.token}`,
        },
        body: JSON.stringify({ status: "DELIVERED" }),
      }
    );
    assert.equal(deliveredRes.status, 200);

    // Rider capacity released back to 0
    const riderAfter = await ctx.instance.db.queryOne<{ active_orders_count: number }>(
      "SELECT active_orders_count FROM riders WHERE id = $1",
      [farRider.id]
    );
    assert.equal(riderAfter?.active_orders_count, 0);
  });

  it("G1 Race Condition: two riders accepting the same order concurrently -> zero double-assignment", async () => {
    const actors = (await (
      await fetch(`${ctx.baseUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      })
    ).json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const orderId = await createReadyOrder(
      ctx.baseUrl,
      actors.customers[0].token,
      actors.restaurants[0].id,
      actors.restaurants[0].token,
      "p3-race-double-assign"
    );

    // Seed two competing PENDING offers for the exact same order
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    const off1 = `off_race_${crypto.randomUUID()}`;
    const off2 = `off_race_${crypto.randomUUID()}`;
    await ctx.instance.db.execute(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
       VALUES ($1, $2, $3, 'PENDING', 0.5, $4, $5)`,
      [off1, orderId, actors.riders[0].id, future, now]
    );
    await ctx.instance.db.execute(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
       VALUES ($1, $2, $3, 'PENDING', 0.6, $4, $5)`,
      [off2, orderId, actors.riders[1].id, future, now]
    );

    // Fire both accepts at the exact same time
    const [r1, r2] = await Promise.all([
      fetch(
        `${ctx.baseUrl}/api/riders/${actors.riders[0].id}/offers/${off1}/accept`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${actors.riders[0].token}` },
        }
      ),
      fetch(
        `${ctx.baseUrl}/api/riders/${actors.riders[1].id}/offers/${off2}/accept`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${actors.riders[1].token}` },
        }
      ),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    // Exactly one rider assigned, and total active count across both riders is strictly 1
    const riderCounts = await ctx.instance.db.query<{ active_orders_count: number }>(
      "SELECT active_orders_count FROM riders WHERE id IN ($1, $2)",
      [actors.riders[0].id, actors.riders[1].id]
    );
    const totalActive = riderCounts.reduce(
      (sum, r) => sum + Number(r.active_orders_count),
      0
    );
    assert.equal(totalActive, 1);
  });

  it("G1 Race Condition: rider with capacity=1 accepting 2 offers concurrently -> never exceeds capacity", async () => {
    const actors = (await (
      await fetch(`${ctx.baseUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 1,
        }),
      })
    ).json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const rider = actors.riders[0];
    const order1 = await createReadyOrder(
      ctx.baseUrl,
      actors.customers[0].token,
      actors.restaurants[0].id,
      actors.restaurants[0].token,
      "p3-race-cap-1"
    );
    const order2 = await createReadyOrder(
      ctx.baseUrl,
      actors.customers[0].token,
      actors.restaurants[0].id,
      actors.restaurants[0].token,
      "p3-race-cap-2"
    );

    const now = new Date().toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    const off1 = `off_cap_${crypto.randomUUID()}`;
    const off2 = `off_cap_${crypto.randomUUID()}`;
    await ctx.instance.db.execute(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
       VALUES ($1, $2, $3, 'PENDING', 0.4, $4, $5)`,
      [off1, order1, rider.id, future, now]
    );
    await ctx.instance.db.execute(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
       VALUES ($1, $2, $3, 'PENDING', 0.5, $4, $5)`,
      [off2, order2, rider.id, future, now]
    );

    const [r1, r2] = await Promise.all([
      fetch(`${ctx.baseUrl}/api/riders/${rider.id}/offers/${off1}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
      fetch(`${ctx.baseUrl}/api/riders/${rider.id}/offers/${off2}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    const riderAfter = await ctx.instance.db.queryOne<{
      active_orders_count: number;
      capacity: number;
    }>("SELECT active_orders_count, capacity FROM riders WHERE id = $1", [
      rider.id,
    ]);
    assert.equal(riderAfter?.capacity, 1);
    assert.equal(riderAfter?.active_orders_count, 1);
  });
});

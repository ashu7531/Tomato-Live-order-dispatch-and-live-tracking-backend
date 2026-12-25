import crypto from "node:crypto";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";

export interface SimulationOptions {
  baseUrl?: string;
  riders: number;
  orders: number;
  restaurants?: number;
  customers?: number;
  riderCapacity?: number;
  webhookSecret?: string;
  maxDurationSeconds?: number;
}

export interface SimulationReport {
  mode: "external" | "in-process";
  riders: number;
  orders_requested: number;
  orders_created: number;
  orders_ready: number;
  orders_delivered: number;
  location_pings_sent: number;
  double_assignments: number;
  capacity_violations: number;
  peak_active_per_rider: number;
  batched_riders_observed: number;
  accept_conflicts_handled: number;
  duration_seconds: number;
  passed: boolean;
}

const CENTER_LAT = 12.9716;
const CENTER_LNG = 77.5946;

function signWebhook(rawBody: string, secret: string): string {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${sig}`;
}

function jitter(base: number, delta: number): number {
  return base + (Math.random() * 2 - 1) * delta;
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        await worker(items[idx], idx);
      }
    }
  );
  await Promise.all(runners);
}

export async function runSimulation(
  opts: SimulationOptions
): Promise<SimulationReport> {
  const webhookSecret = opts.webhookSecret ?? "whsec_aiopen_r2_test";
  const riderCapacity = opts.riderCapacity ?? 2;
  const restaurantCount = opts.restaurants ?? Math.max(2, Math.min(10, Math.ceil(opts.orders / 30)));
  const customerCount = opts.customers ?? Math.max(5, Math.min(50, Math.ceil(opts.orders / 6)));
  const maxDurationSeconds = opts.maxDurationSeconds ?? 120;

  let baseUrl = opts.baseUrl?.replace(/\/$/, "");
  let cleanup: (() => Promise<void>) | undefined;
  let mode: "external" | "in-process" = "external";

  if (!baseUrl) {
    mode = "in-process";
    const instance = await createApp({
      NODE_ENV: "test",
      DATABASE_URL: "",
      REDIS_URL: "",
      DB_PATH: ":memory:",
      JWT_SECRET: "sim-jwt-secret-key-12345",
      ENABLE_EVAL_HOOKS: "true",
      PAYMENT_WEBHOOK_SECRET: webhookSecret,
      DISPATCH_RADIUS_KM: "10",
      DISPATCH_OFFER_TIMEOUT_SECONDS: "30",
      RIDER_OFFLINE_AFTER_SECONDS: "60",
      RATE_LIMIT_ENABLED: "false", // Disable only for high-burst local simulation
    });
    // Start real async dispatch worker polling outside HTTP handlers
    instance.worker.start(100);

    const server = await new Promise<Server>((resolve) => {
      const s = instance.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind simulator server");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    cleanup = async () => {
      instance.worker.stop();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      await instance.close();
    };
  }

  const startMs = Date.now();
  const simTag = crypto.randomBytes(3).toString("hex");

  try {
    // 1. Spawn actors via exact eval hook
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        riders: opts.riders,
        restaurants: restaurantCount,
        customers: customerCount,
        near: { lat: CENTER_LAT, lng: CENTER_LNG },
        rider_capacity: riderCapacity,
      }),
    });
    if (!actorsRes.ok) {
      throw new Error(`Failed to spawn actors: HTTP ${actorsRes.status}`);
    }
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const riderCoords = new Map<string, { lat: number; lng: number }>();
    const activeOrdersByRider = new Map<string, Set<string>>();
    const assignedRiderByOrder = new Map<string, string>();
    const deliveredOrders = new Set<string>();

    let doubleAssignments = 0;
    let capacityViolations = 0;
    let peakActivePerRider = 0;
    let batchedRidersObserved = 0;
    let acceptConflictsHandled = 0;
    let locationPingsSent = 0;

    for (const r of actors.riders) {
      riderCoords.set(r.id, {
        lat: jitter(CENTER_LAT, 0.01),
        lng: jitter(CENTER_LNG, 0.01),
      });
      activeOrdersByRider.set(r.id, new Set());
    }

    // 2. Initial location pings for all moving riders
    await runPool(actors.riders, 20, async (r) => {
      const pos = riderCoords.get(r.id)!;
      const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${r.token}`,
        },
        body: JSON.stringify(pos),
      });
      if (res.ok) locationPingsSent++;
    });

    // 3. Create orders -> signed payment webhook -> ACCEPTED -> READY
    let ordersCreated = 0;
    let ordersReady = 0;
    const orderIndices = Array.from({ length: opts.orders }, (_, i) => i);

    await runPool(orderIndices, 20, async (idx) => {
      const cust = actors.customers[idx % actors.customers.length];
      const rest = actors.restaurants[idx % actors.restaurants.length];
      const delivery = {
        lat: jitter(CENTER_LAT, 0.015),
        lng: jitter(CENTER_LNG, 0.015),
      };

      const createRes = await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": `sim-${simTag}-${idx}`,
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: "Sim Combo", quantity: 1, price: 200 }],
          delivery,
        }),
      });
      if (!createRes.ok) {
        throw new Error(`Order create failed (${idx}): HTTP ${createRes.status}`);
      }
      const order = (await createRes.json()) as { id: string; total: number };
      ordersCreated++;

      const payBody = JSON.stringify({
        id: `sim-pay-${simTag}-${idx}`,
        type: "payment.succeeded",
        data: { order_id: order.id, amount: order.total },
      });
      const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature": signWebhook(payBody, webhookSecret),
        },
        body: payBody,
      });
      if (!payRes.ok) {
        throw new Error(`Webhook failed (${idx}): HTTP ${payRes.status}`);
      }

      const acceptRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "ACCEPTED" }),
      });
      if (!acceptRes.ok) {
        throw new Error(`ACCEPTED failed (${idx}): HTTP ${acceptRes.status}`);
      }

      const readyRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "READY" }),
      });
      if (!readyRes.ok) {
        throw new Error(`READY failed (${idx}): HTTP ${readyRes.status}`);
      }
      ordersReady++;
    });

    // 4. Rider simulation loop: move -> poll offers -> accept -> pickup -> deliver
    const deadlineMs = startMs + maxDurationSeconds * 1000;
    let round = 0;

    while (deliveredOrders.size < ordersReady && Date.now() < deadlineMs) {
      round++;

      // Move riders slightly every round to emulate real moving GPS telemetry
      await runPool(actors.riders, 25, async (rider) => {
        const pos = riderCoords.get(rider.id)!;
        pos.lat = Number((pos.lat + jitter(0, 0.0012)).toFixed(6));
        pos.lng = Number((pos.lng + jitter(0, 0.0012)).toFixed(6));

        const locRes = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify(pos),
        });
        if (locRes.ok) locationPingsSent++;

        // Poll offers & accept atomically
        const offersRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        if (offersRes.ok) {
          const { offers } = (await offersRes.json()) as {
            offers: Array<{ offer_id: string; order_id: string }>;
          };
          for (const offer of offers) {
            const acceptRes = await fetch(
              `${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              {
                method: "POST",
                headers: { Authorization: `Bearer ${rider.token}` },
              }
            );
            if (acceptRes.status === 200) {
              const previousRider = assignedRiderByOrder.get(offer.order_id);
              if (previousRider && previousRider !== rider.id) {
                doubleAssignments++;
              }
              assignedRiderByOrder.set(offer.order_id, rider.id);

              const set = activeOrdersByRider.get(rider.id)!;
              set.add(offer.order_id);
              if (set.size > peakActivePerRider) {
                peakActivePerRider = set.size;
              }
              if (set.size >= 2) batchedRidersObserved++;
              if (set.size > rider.capacity) capacityViolations++;
            } else if (acceptRes.status === 409) {
              acceptConflictsHandled++;
            }
          }
        }

        // Progress assigned orders: PICKED_UP -> DELIVERED
        const currentActive = [...activeOrdersByRider.get(rider.id)!];
        for (const orderId of currentActive) {
          const pickRes = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({ status: "PICKED_UP" }),
          });
          if (!pickRes.ok) continue;

          // Simulate one transit movement ping before delivering
          pos.lat = Number((pos.lat + jitter(0, 0.0008)).toFixed(6));
          pos.lng = Number((pos.lng + jitter(0, 0.0008)).toFixed(6));
          const transitPing = await fetch(
            `${baseUrl}/api/riders/${rider.id}/location`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify(pos),
            }
          );
          if (transitPing.ok) locationPingsSent++;

          const delRes = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({ status: "DELIVERED" }),
          });
          if (delRes.ok) {
            activeOrdersByRider.get(rider.id)!.delete(orderId);
            deliveredOrders.add(orderId);
          }
        }
      });

      // Give background async dispatch worker a brief cycle before next poll
      if (deliveredOrders.size < ordersReady) {
        await new Promise((r) => setTimeout(r, round < 4 ? 180 : 250));
      }
    }

    const durationSeconds = Number(((Date.now() - startMs) / 1000).toFixed(2));
    const passed =
      deliveredOrders.size === ordersReady &&
      ordersReady === opts.orders &&
      doubleAssignments === 0 &&
      capacityViolations === 0 &&
      durationSeconds <= maxDurationSeconds;

    return {
      mode,
      riders: opts.riders,
      orders_requested: opts.orders,
      orders_created: ordersCreated,
      orders_ready: ordersReady,
      orders_delivered: deliveredOrders.size,
      location_pings_sent: locationPingsSent,
      double_assignments: doubleAssignments,
      capacity_violations: capacityViolations,
      peak_active_per_rider: peakActivePerRider,
      batched_riders_observed: batchedRidersObserved,
      accept_conflicts_handled: acceptConflictsHandled,
      duration_seconds: durationSeconds,
      passed,
    };
  } finally {
    if (cleanup) await cleanup();
  }
}

function parseArg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  if (!hit) return fallback;
  const parsed = Number(hit.slice(prefix.length));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseStrArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const isCliRun =
  process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/simulate.ts") ?? false;

if (isCliRun) {
  const riders = parseArg("riders", 100);
  const orders = parseArg("orders", 300);
  const riderCapacity = parseArg("capacity", 2);
  const baseUrl = parseStrArg("base-url");

  console.log(
    `Starting Tomato Live load simulation: ${riders} riders, ${orders} orders ` +
      `(capacity=${riderCapacity}, target=${baseUrl ?? "in-process"})...`
  );

  runSimulation({ baseUrl, riders, orders, riderCapacity })
    .then((report) => {
      console.log("\n=== Simulation Report ===");
      console.log(JSON.stringify(report, null, 2));
      if (!report.passed) {
        console.error("\nSIMULATION FAILED invariant or duration check!");
        process.exit(1);
      }
      console.log("\nSIMULATION PASSED: Zero double-assignments, zero capacity violations!");
    })
    .catch((err) => {
      console.error("Simulation error:", err);
      process.exit(1);
    });
}

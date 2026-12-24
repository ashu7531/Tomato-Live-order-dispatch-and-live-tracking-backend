import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import type { TrackingSnapshot } from "../src/modules/tracking/tracking.routes.js";

const WEBHOOK_SECRET = "whsec_aiopen_r2_test";

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${sig}`;
}

interface SseMessage {
  id: string;
  event: string;
  data: TrackingSnapshot;
}

class SseReader {
  private readonly controller = new AbortController();
  private readonly queue: SseMessage[] = [];
  private readonly waiters: Array<(msg: SseMessage) => void> = [];
  private buffer = "";
  private readerPromise: Promise<void>;

  constructor(private readonly response: Response) {
    this.readerPromise = this.pump();
  }

  static async connect(url: string, headers: Record<string, string> = {}) {
    const controller = new AbortController();
    const res = await fetch(url, { headers, signal: controller.signal });
    if (res.status !== 200) {
      throw new Error(`Unexpected SSE status: ${res.status}`);
    }
    const reader = new SseReader(res);
    (reader as unknown as { controller: AbortController }).controller = controller;
    return reader;
  }

  private async pump(): Promise<void> {
    if (!this.response.body) return;
    const reader = this.response.body.getReader();
    const decoder = new TextDecoder();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });

        let boundary = this.buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const rawBlock = this.buffer.slice(0, boundary);
          this.buffer = this.buffer.slice(boundary + 2);
          boundary = this.buffer.indexOf("\n\n");

          if (!rawBlock.trim() || rawBlock.startsWith(":")) continue;

          let id = "";
          let event = "message";
          let dataLine = "";
          for (const line of rawBlock.split("\n")) {
            if (line.startsWith("id:")) id = line.slice(3).trim();
            else if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }

          if (dataLine) {
            const msg: SseMessage = {
              id,
              event,
              data: JSON.parse(dataLine) as TrackingSnapshot,
            };
            const waiter = this.waiters.shift();
            if (waiter) waiter(msg);
            else this.queue.push(msg);
          }
        }
      }
    } catch {
      // Expected on abort/close
    }
  }

  async nextEvent(timeoutMs = 3000): Promise<SseMessage> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    return new Promise<SseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
      }, timeoutMs);

      const onMsg = (msg: SseMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async waitFor(
    predicate: (msg: SseMessage) => boolean,
    timeoutMs = 4000
  ): Promise<SseMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await this.nextEvent(Math.max(100, deadline - Date.now()));
      if (predicate(msg)) return msg;
    }
    throw new Error("Timed out waiting for matching SSE event");
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.readerPromise.catch(() => {});
  }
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
    DISPATCH_RADIUS_KM: "15",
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

describe("Phase 4 — Live Tracking SSE & Dynamic ETA (M5)", () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>>;

  before(async () => {
    ctx = await startTestServer();
  });

  after(async () => {
    await ctx.stop();
  });

  it("streams real-time status, rider location, and decreasing ETA across the full delivery lifecycle", async () => {
    const actors = (await (
      await fetch(`${ctx.baseUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 1,
          restaurants: 1,
          customers: 2,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      })
    ).json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];
    const otherCust = actors.customers[1];

    // Pin restaurant at origin and rider ~0.5 km away
    await ctx.instance.db.execute(
      "UPDATE restaurants SET lat = $1, lng = $2 WHERE id = $3",
      [12.9716, 77.5946, rest.id]
    );
    await fetch(`${ctx.baseUrl}/api/riders/${rider.id}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify({ lat: 12.975, lng: 77.5946 }),
    });

    // Customer creates order delivering ~6 km north
    const order = (await (
      await fetch(`${ctx.baseUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": "p4-track-order-1",
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: "Thali", quantity: 1, price: 320 }],
          delivery: { lat: 13.025, lng: 77.5946 },
        }),
      })
    ).json()) as { id: string; total: number };

    // Auth & ownership guards
    const unauth = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/track`);
    assert.equal(unauth.status, 401);

    const forbidden = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/track`, {
      headers: { Authorization: `Bearer ${otherCust.token}` },
    });
    assert.equal(forbidden.status, 403);

    // Connect two SSE watchers (one using Authorization header, one using ?token= query param)
    const sse1 = await SseReader.connect(
      `${ctx.baseUrl}/api/orders/${order.id}/track`,
      { Authorization: `Bearer ${cust.token}` }
    );
    const sse2 = await SseReader.connect(
      `${ctx.baseUrl}/api/orders/${order.id}/track?token=${encodeURIComponent(cust.token)}`
    );

    try {
      // Initial snapshots arrive on both streams
      const snap1 = await sse1.nextEvent();
      assert.equal(snap1.event, "snapshot");
      assert.equal(snap1.data.status, "PLACED");
      assert.equal(snap1.data.rider_location, null);
      assert.ok(snap1.data.eta_minutes > 10);

      const snap2 = await sse2.nextEvent();
      assert.equal(snap2.event, "snapshot");

      // Closing watcher #1 must NOT cut off watcher #2
      await sse1.close();

      // Pay -> ACCEPT -> READY
      const payBody = JSON.stringify({
        id: "evt_p4_pay_1",
        type: "payment.succeeded",
        data: { order_id: order.id, amount: order.total },
      });
      await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature": signWebhook(payBody),
        },
        body: payBody,
      });
      await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "ACCEPTED" }),
      });
      await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "READY" }),
      });

      const readyEvt = await sse2.waitFor((m) => m.data.status === "READY");
      assert.equal(readyEvt.event, "update");

      // Dispatch assigns rider & rider accepts
      await ctx.instance.worker.tick();
      const offers = (await (
        await fetch(`${ctx.baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        })
      ).json()) as { offers: Array<{ offer_id: string }> };
      assert.equal(offers.offers.length, 1);

      await fetch(
        `${ctx.baseUrl}/api/riders/${rider.id}/offers/${offers.offers[0].offer_id}/accept`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${rider.token}` },
        }
      );

      const assignedEvt = await sse2.waitFor((m) => m.data.rider_id === rider.id);
      assert.ok(assignedEvt.data.rider_location);

      // Rider picks up order at restaurant
      await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: "PICKED_UP" }),
      });

      const pickedUpEvt = await sse2.waitFor((m) => m.data.status === "PICKED_UP");
      const etaFar = pickedUpEvt.data.eta_minutes;

      // Rider moves very close to delivery destination (13.025, 77.5946)
      await fetch(`${ctx.baseUrl}/api/riders/${rider.id}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ lat: 13.022, lng: 77.5946 }),
      });

      const movedEvt = await sse2.waitFor(
        (m) =>
          m.data.trigger_event === "rider.location" &&
          m.data.rider_location !== null &&
          Math.abs(m.data.rider_location.lat - 13.022) < 0.0001
      );
      assert.ok(
        movedEvt.data.eta_minutes < etaFar,
        `Expected ETA to decrease as rider nears destination (${movedEvt.data.eta_minutes} < ${etaFar})`
      );

      // Order delivered -> ETA drops to 0
      await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: "DELIVERED" }),
      });

      const deliveredEvt = await sse2.waitFor((m) => m.data.status === "DELIVERED");
      assert.equal(deliveredEvt.data.eta_minutes, 0);
    } finally {
      await sse1.close();
      await sse2.close();
    }
  });
});

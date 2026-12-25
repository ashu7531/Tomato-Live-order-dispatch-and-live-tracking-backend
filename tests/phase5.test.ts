import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import type { SupportAskResponse } from "../src/modules/support/supportService.js";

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
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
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

describe("Phase 5 — Grounded AI Support & Delay Classification (M7)", () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>>;
  let rider: { id: string; token: string };
  let rest: { id: string; token: string };
  let cust: { id: string; token: string };
  let otherCust: { id: string; token: string };

  before(async () => {
    ctx = await startTestServer();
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
    rider = actors.riders[0];
    rest = actors.restaurants[0];
    cust = actors.customers[0];
    otherCust = actors.customers[1];
  });

  after(async () => {
    await ctx.stop();
  });

  async function placeOrder(idemKey: string): Promise<{ id: string; total: number }> {
    const res = await fetch(`${ctx.baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cust.token}`,
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: "Veg Pulav", quantity: 1, price: 180 }],
        delivery: { lat: 12.985, lng: 77.605 },
      }),
    });
    assert.equal(res.status, 201);
    return (await res.json()) as { id: string; total: number };
  }

  async function payOrder(orderId: string, amount: number, evtId: string): Promise<void> {
    const body = JSON.stringify({
      id: evtId,
      type: "payment.succeeded",
      data: { order_id: orderId, amount },
    });
    const res = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": signWebhook(body),
      },
      body,
    });
    assert.equal(res.status, 200);
  }

  async function ask(
    token: string,
    payload: { order_id?: string; question: string }
  ): Promise<SupportAskResponse> {
    const res = await fetch(`${ctx.baseUrl}/api/support/ask`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as SupportAskResponse;
  }

  it("never invents a status for missing orders and enforces ownership", async () => {
    const missingRes = await fetch(`${ctx.baseUrl}/api/support/ask`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cust.token}`,
      },
      body: JSON.stringify({
        order_id: "ord_does_not_exist",
        question: "Where is my order?",
      }),
    });
    assert.equal(missingRes.status, 404);

    const order = await placeOrder("p5-ownership-1");
    const forbiddenRes = await fetch(`${ctx.baseUrl}/api/support/ask`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${otherCust.token}`,
      },
      body: JSON.stringify({
        order_id: order.id,
        question: "Where is my order?",
      }),
    });
    assert.equal(forbiddenRes.status, 403);
  });

  it("executes all 5 grounded DB tools, extracts order_id from text, and classifies delays across lifecycle", async () => {
    const order = await placeOrder("p5-full-1");

    // 1. Unpaid PLACED -> PAYMENT_PENDING (also tests extracting order_id from question text)
    const r1 = await ask(cust.token, {
      question: `Where is my order ${order.id}?`,
    });
    assert.equal(r1.grounded, true);
    assert.equal(r1.order_id, order.id);
    assert.equal(r1.order_status, "PLACED");
    assert.equal(r1.delay_reason.code, "PAYMENT_PENDING");
    assert.ok(r1.answer.includes("PLACED"));
    assert.deepEqual(
      r1.tool_calls.map((t) => t.name),
      [
        "get_order_status",
        "get_order_timeline",
        "get_dispatch_info",
        "get_rider_and_eta",
        "classify_delay_reason",
      ]
    );

    // 2. Paid PLACED sitting > 5 min -> RESTAURANT_ACCEPT_DELAY
    await payOrder(order.id, order.total, "p5_pay_1");
    const sixMinAgo = new Date(Date.now() - 6 * 60_000).toISOString();
    await ctx.instance.db.execute(
      "UPDATE order_events SET created_at = $1 WHERE order_id = $2 AND to_status = 'PLACED'",
      [sixMinAgo, order.id]
    );
    const r2 = await ask(cust.token, {
      order_id: order.id,
      question: "Why is my order late?",
    });
    assert.equal(r2.delay_reason.code, "RESTAURANT_ACCEPT_DELAY");

    // 3. ACCEPTED sitting > 15 min -> KITCHEN_PREP_DELAY
    await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rest.token}`,
      },
      body: JSON.stringify({ status: "ACCEPTED" }),
    });
    const fifteenMinAgo = new Date(Date.now() - 15 * 60_000).toISOString();
    await ctx.instance.db.execute(
      "UPDATE order_events SET created_at = $1 WHERE order_id = $2 AND to_status = 'ACCEPTED'",
      [fifteenMinAgo, order.id]
    );
    const r3 = await ask(cust.token, {
      order_id: order.id,
      question: "Why is it taking so long?",
    });
    assert.equal(r3.order_status, "ACCEPTED");
    assert.equal(r3.delay_reason.code, "KITCHEN_PREP_DELAY");

    // 4. READY with no eligible rider -> NO_RIDER_FOUND
    await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rest.token}`,
      },
      body: JSON.stringify({ status: "READY" }),
    });
    await ctx.instance.db.execute(
      "UPDATE dispatch_jobs SET status = 'EXHAUSTED', last_error = 'No eligible rider in radius' WHERE order_id = $1",
      [order.id]
    );
    const r4 = await ask(cust.token, {
      order_id: order.id,
      question: "Why is my order delayed?",
    });
    assert.equal(r4.order_status, "READY");
    assert.equal(r4.delay_reason.code, "NO_RIDER_FOUND");

    // 5. READY with expired offer -> OFFER_TIMEOUT_RETRY
    await ctx.instance.db.execute(
      "UPDATE dispatch_jobs SET status = 'PENDING', last_error = NULL WHERE order_id = $1",
      [order.id]
    );
    const pastIso = new Date(Date.now() - 35_000).toISOString();
    const offerId = `off_p5_${crypto.randomUUID()}`;
    await ctx.instance.db.execute(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
       VALUES ($1, $2, $3, 'EXPIRED', 0.8, $4, $4)`,
      [offerId, order.id, rider.id, pastIso]
    );
    const r5 = await ask(cust.token, {
      order_id: order.id,
      question: "Why hasn't a rider been assigned?",
    });
    assert.equal(r5.delay_reason.code, "OFFER_TIMEOUT_RETRY");

    // 6. Rider assigned but silent > 60s -> RIDER_OFFLINE
    const twoMinAgo = new Date(Date.now() - 120_000).toISOString();
    await ctx.instance.db.execute(
      "UPDATE orders SET rider_id = $1 WHERE id = $2",
      [rider.id, order.id]
    );
    await ctx.instance.db.execute(
      "UPDATE riders SET last_seen_at = $1, is_online = 0 WHERE id = $2",
      [twoMinAgo, rider.id]
    );
    const r6 = await ask(cust.token, {
      order_id: order.id,
      question: "Where is my rider?",
    });
    assert.equal(r6.delay_reason.code, "RIDER_OFFLINE");

    // 7. Rider comes back online, picks up, delayed 25 min -> TRANSIT_DELAY
    await fetch(`${ctx.baseUrl}/api/riders/${rider.id}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify({ lat: 12.978, lng: 77.6 }),
    });
    await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify({ status: "PICKED_UP" }),
    });
    const twentyFiveMinAgo = new Date(Date.now() - 25 * 60_000).toISOString();
    await ctx.instance.db.execute(
      "UPDATE order_events SET created_at = $1 WHERE order_id = $2 AND to_status = 'PICKED_UP'",
      [twentyFiveMinAgo, order.id]
    );
    const r7 = await ask(cust.token, {
      order_id: order.id,
      question: "Why is it late?",
    });
    assert.equal(r7.order_status, "PICKED_UP");
    assert.equal(r7.delay_reason.code, "TRANSIT_DELAY");
    assert.ok(r7.eta_minutes >= 1);

    // 8. DELIVERED -> COMPLETED, eta_minutes === 0
    await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify({ status: "DELIVERED" }),
    });
    const r8 = await ask(cust.token, {
      order_id: order.id,
      question: "Where is my order?",
    });
    assert.equal(r8.order_status, "DELIVERED");
    assert.equal(r8.delay_reason.code, "COMPLETED");
    assert.equal(r8.eta_minutes, 0);
  });
});

import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";

const WEBHOOK_SECRET = "whsec_aiopen_r2_test";

function signWebhookPayload(
  rawBody: string,
  secret = WEBHOOK_SECRET,
  timestamp = Math.floor(Date.now() / 1000)
): string {
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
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
    PAYMENT_WEBHOOK_TOLERANCE_SECONDS: "300",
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

describe("Phase 2 — Orders, State Machine (M2) & Payment Webhook (M6)", () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>>;
  let customerToken: string;
  let otherCustomerToken: string;
  let restaurantId: string;
  let restaurantToken: string;

  before(async () => {
    ctx = await startTestServer();

    const actorsRes = await fetch(`${ctx.baseUrl}/api/eval/actors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    assert.equal(actorsRes.status, 201);
    const actors = (await actorsRes.json()) as {
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    customerToken = actors.customers[0].token;
    otherCustomerToken = actors.customers[1].token;
    restaurantId = actors.restaurants[0].id;
    restaurantToken = actors.restaurants[0].token;
  });

  after(async () => {
    await ctx.stop();
  });

  it("creates orders idempotently with Idempotency-Key and enforces ownership on GET", async () => {
    const payload = {
      restaurant_id: restaurantId,
      items: [
        { name: "Masala Dosa", quantity: 2, price: 120 },
        { name: "Filter Coffee", quantity: 1, price: 60 },
      ],
      delivery: { lat: 12.98, lng: 77.6 },
    };

    const res1 = await fetch(`${ctx.baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": "idem-order-key-001",
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res1.status, 201);
    const order1 = (await res1.json()) as {
      id: string;
      status: string;
      total: number;
      payment_status: string;
    };
    assert.ok(order1.id);
    assert.equal(order1.status, "PLACED");
    assert.equal(order1.total, 300);
    assert.equal(order1.payment_status, "PENDING");

    // Retry with same Idempotency-Key -> returns exact same order with HTTP 200
    const res2 = await fetch(`${ctx.baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": "idem-order-key-001",
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res2.status, 200);
    const order2 = (await res2.json()) as { id: string; status: string; total: number };
    assert.equal(order2.id, order1.id);
    assert.equal(order2.total, 300);

    // Another customer cannot read this order
    const forbiddenRes = await fetch(`${ctx.baseUrl}/api/orders/${order1.id}`, {
      headers: { Authorization: `Bearer ${otherCustomerToken}` },
    });
    assert.equal(forbiddenRes.status, 403);

    // Owner can read order + event trail
    const getRes = await fetch(`${ctx.baseUrl}/api/orders/${order1.id}`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(getRes.status, 200);
    const got = (await getRes.json()) as {
      id: string;
      events: Array<{ to_status: string }>;
    };
    assert.equal(got.id, order1.id);
    assert.equal(got.events.length, 1);
    assert.equal(got.events[0].to_status, "PLACED");
  });

  it("blocks ACCEPTED before payment, rejects forged/replayed webhooks, and processes valid webhook idempotently", async () => {
    const createRes = await fetch(`${ctx.baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": "idem-order-key-002",
      },
      body: JSON.stringify({
        restaurant_id: restaurantId,
        items: [{ name: "Paneer Bowl", quantity: 1, price: 250 }],
        delivery: { lat: 12.975, lng: 77.595 },
      }),
    });
    const order = (await createRes.json()) as { id: string; total: number };

    // Restaurant cannot accept before payment succeeds
    const prematureAccept = await fetch(
      `${ctx.baseUrl}/api/orders/${order.id}/status`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${restaurantToken}`,
        },
        body: JSON.stringify({ status: "ACCEPTED" }),
      }
    );
    assert.equal(prematureAccept.status, 409);
    const preBody = (await prematureAccept.json()) as { error: { code: string } };
    assert.equal(preBody.error.code, "PAYMENT_REQUIRED");

    const webhookBody = JSON.stringify({
      id: "evt_pay_002",
      type: "payment.succeeded",
      data: { order_id: order.id, amount: order.total },
    });

    // Missing signature -> 401
    const missingSig = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: webhookBody,
    });
    assert.equal(missingSig.status, 401);

    // Forged signature (wrong secret) -> 401
    const forgedSig = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": signWebhookPayload(webhookBody, "wrong_secret"),
      },
      body: webhookBody,
    });
    assert.equal(forgedSig.status, 401);

    // Tampered body after signing -> 401
    const validSigForOriginal = signWebhookPayload(webhookBody);
    const tamperedBody = JSON.stringify({
      id: "evt_pay_002",
      type: "payment.succeeded",
      data: { order_id: order.id, amount: 1 },
    });
    const tamperedRes = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": validSigForOriginal,
      },
      body: tamperedBody,
    });
    assert.equal(tamperedRes.status, 401);

    // Replayed old timestamp -> 401 REPLAY_DETECTED
    const oldTimestamp = Math.floor(Date.now() / 1000) - 600;
    const replayRes = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": signWebhookPayload(webhookBody, WEBHOOK_SECRET, oldTimestamp),
      },
      body: webhookBody,
    });
    assert.equal(replayRes.status, 401);
    const replayErr = (await replayRes.json()) as { error: { code: string } };
    assert.equal(replayErr.error.code, "REPLAY_DETECTED");

    // Wrong amount with valid signature -> 409 AMOUNT_MISMATCH
    const wrongAmtBody = JSON.stringify({
      id: "evt_pay_wrong_amt",
      type: "payment.succeeded",
      data: { order_id: order.id, amount: 99 },
    });
    const wrongAmtRes = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": signWebhookPayload(wrongAmtBody),
      },
      body: wrongAmtBody,
    });
    assert.equal(wrongAmtRes.status, 409);

    // Valid signature -> 200 ok
    const okRes = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": signWebhookPayload(webhookBody),
      },
      body: webhookBody,
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { ok: boolean; idempotent: boolean; payment_status: string };
    assert.equal(okBody.ok, true);
    assert.equal(okBody.idempotent, false);
    assert.equal(okBody.payment_status, "SUCCEEDED");

    // Duplicate event replay -> 200 idempotent: true
    const dupRes = await fetch(`${ctx.baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": signWebhookPayload(webhookBody),
      },
      body: webhookBody,
    });
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as { idempotent: boolean };
    assert.equal(dupBody.idempotent, true);

    // Restaurant can NOT skip ACCEPTED and jump straight to READY
    const skipRes = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${restaurantToken}`,
      },
      body: JSON.stringify({ status: "READY" }),
    });
    assert.equal(skipRes.status, 409);

    // Now ACCEPTED succeeds
    const acceptRes = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${restaurantToken}`,
      },
      body: JSON.stringify({ status: "ACCEPTED" }),
    });
    assert.equal(acceptRes.status, 200);
    const accepted = (await acceptRes.json()) as { status: string };
    assert.equal(accepted.status, "ACCEPTED");

    // Customer cannot cancel once ACCEPTED
    const lateCancel = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({ status: "CANCELLED" }),
    });
    assert.equal(lateCancel.status, 409);

    // Restaurant marks READY -> atomically enqueues dispatch_jobs outbox row
    const readyRes = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${restaurantToken}`,
      },
      body: JSON.stringify({ status: "READY" }),
    });
    assert.equal(readyRes.status, 200);

    const dispatchJob = await ctx.instance.db.queryOne<{ status: string }>(
      "SELECT status FROM dispatch_jobs WHERE order_id = $1",
      [order.id]
    );
    assert.ok(dispatchJob);
    assert.equal(dispatchJob.status, "PENDING");
  });

  it("allows customer to cancel while PLACED and blocks further transitions after CANCELLED", async () => {
    const createRes = await fetch(`${ctx.baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": "idem-order-key-003",
      },
      body: JSON.stringify({
        restaurant_id: restaurantId,
        items: [{ name: "Idli Vada", quantity: 1, price: 80 }],
        delivery: { lat: 12.971, lng: 77.594 },
      }),
    });
    const order = (await createRes.json()) as { id: string };

    const cancelRes = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({ status: "CANCELLED", note: "Changed my mind" }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = (await cancelRes.json()) as { status: string };
    assert.equal(cancelled.status, "CANCELLED");

    const afterCancel = await fetch(`${ctx.baseUrl}/api/orders/${order.id}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${restaurantToken}`,
      },
      body: JSON.stringify({ status: "ACCEPTED" }),
    });
    assert.equal(afterCancel.status, 409);
  });
});

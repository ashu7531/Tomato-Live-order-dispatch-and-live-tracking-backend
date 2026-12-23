import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";

async function startTestServer(envOverrides: Partial<Record<string, string>> = {}) {
  const instance = await createApp({
    NODE_ENV: "test",
    DATABASE_URL: "",
    REDIS_URL: "",
    DB_PATH: ":memory:",
    JWT_SECRET: "test-jwt-secret-key-12345",
    ENABLE_EVAL_HOOKS: "true",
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

describe("Phase 1 — Setup, Auth (M1), Eval Hooks & OpenAPI /docs", () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>>;

  before(async () => {
    ctx = await startTestServer();
  });

  after(async () => {
    await ctx.stop();
  });

  it("GET /health returns 200 ok with database and cache dependency status", async () => {
    const res = await fetch(`${ctx.baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      status: string;
      service: string;
      dependencies: {
        database: { engine: string; ok: boolean };
        cache: { engine: string; ok: boolean };
      };
    };
    assert.equal(body.status, "ok");
    assert.equal(body.service, "tomato-live-backend");
    assert.equal(body.dependencies.database.ok, true);
    assert.equal(body.dependencies.cache.ok, true);
  });

  it("GET /docs.json returns valid OpenAPI 3.0 spec and /docs serves HTML", async () => {
    const jsonRes = await fetch(`${ctx.baseUrl}/docs.json`);
    assert.equal(jsonRes.status, 200);
    const spec = (await jsonRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    assert.ok(spec.openapi.startsWith("3.0"));
    assert.ok(spec.paths["/api/auth/register"]);
    assert.ok(spec.paths["/api/eval/actors"]);

    const htmlRes = await fetch(`${ctx.baseUrl}/docs/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("swagger-ui"));
  });

  it("registers users across roles, enforces duplicate email conflict, and authenticates via JWT", async () => {
    const regRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "customer1@example.com",
        password: "password123",
        name: "Asha",
        role: "customer",
      }),
    });
    assert.equal(regRes.status, 201);
    const regBody = (await regRes.json()) as {
      token: string;
      user: { id: string; role: string; email: string };
    };
    assert.ok(regBody.token);
    assert.equal(regBody.user.role, "customer");
    assert.equal(regBody.user.email, "customer1@example.com");

    const dupRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "customer1@example.com",
        password: "password123",
        name: "Asha Duplicate",
        role: "customer",
      }),
    });
    assert.equal(dupRes.status, 409);
    const dupBody = (await dupRes.json()) as { error: { code: string; message: string } };
    assert.equal(dupBody.error.code, "EMAIL_EXISTS");

    const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "customer1@example.com",
        password: "password123",
      }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = (await loginRes.json()) as { token: string };
    assert.ok(loginBody.token);

    const badLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "customer1@example.com",
        password: "wrong-password",
      }),
    });
    assert.equal(badLogin.status, 401);

    const unauthRes = await fetch(`${ctx.baseUrl}/api/auth/me`);
    assert.equal(unauthRes.status, 401);

    const meRes = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(meRes.status, 200);
    const meBody = (await meRes.json()) as { user: { id: string; role: string } };
    assert.equal(meBody.user.id, regBody.user.id);
    assert.equal(meBody.user.role, "customer");
  });

  it("returns consistent validation error format on invalid input", async () => {
    const res = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "not-an-email",
        password: "123",
        name: "",
        role: "superhero",
      }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as {
      error: { code: string; message: string; details: unknown };
    };
    assert.equal(body.error.code, "VALIDATION_ERROR");
    assert.ok(body.error.message);
    assert.ok(body.error.details);
  });

  it("returns consistent 404 error format for unknown routes", async () => {
    const res = await fetch(`${ctx.baseUrl}/api/does-not-exist`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "NOT_FOUND");
  });

  it("POST /api/eval/actors creates riders, restaurants, customers and warms geo cache", async () => {
    const res = await fetch(`${ctx.baseUrl}/api/eval/actors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        riders: 3,
        restaurants: 2,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    assert.equal(body.riders.length, 3);
    assert.equal(body.restaurants.length, 2);
    assert.equal(body.customers.length, 2);

    // Check riders are indexed in the realtime geo cache
    const nearby = await ctx.instance.cache.findNearbyOnlineRiders(
      12.9716,
      77.5946,
      5
    );
    assert.equal(nearby.length, 3);

    const meRes = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${body.riders[0].token}` },
    });
    assert.equal(meRes.status, 200);
    const meBody = (await meRes.json()) as {
      user: { role: string; rider_id: string };
    };
    assert.equal(meBody.user.role, "rider");
    assert.equal(meBody.user.rider_id, body.riders[0].id);
  });

  it("POST /api/eval/actors returns 404 when ENABLE_EVAL_HOOKS=false", async () => {
    const disabled = await startTestServer({ ENABLE_EVAL_HOOKS: "false" });
    try {
      const res = await fetch(`${disabled.baseUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1 }),
      });
      assert.equal(res.status, 404);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "EVAL_HOOKS_DISABLED");
    } finally {
      await disabled.stop();
    }
  });
});

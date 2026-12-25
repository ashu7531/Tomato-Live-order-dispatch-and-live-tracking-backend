# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for **Tomato Live** (India AI Open Round 2): an order dispatch and live tracking platform designed for **50,000 orders/day** in a single city.

> **Interactive API Docs:** `/docs` (OpenAPI 3.0.3 JSON at `/docs.json`)  
> **Health Check:** `/health` (reports PostgreSQL & Redis status)

---

## Tech Stack
- **Runtime & API:** Node.js (TypeScript) + Express + Zod validation
- **Primary Database:** PostgreSQL (`pg`) — ACID transactions, row-level locking (`FOR UPDATE SKIP LOCKED`), and transactional outbox *(falls back to built-in `node:sqlite` only when `DATABASE_URL` is unset for zero-daemon local unit tests)*
- **Hot Geospatial & Realtime Layer:** Redis (`ioredis`) — `GEOADD`/`GEOSEARCH` for nearby-rider queries, 60-second TTL offline detection, reference-counted Pub/Sub for live tracking *(falls back to in-memory adapter only when `REDIS_URL` is unset for tests)*
- **Async Dispatch:** Dedicated background `DispatchWorker` driven by the durable `dispatch_jobs` outbox (never inside HTTP request handlers)
- **Realtime Tracking:** Server-Sent Events (SSE) with dynamic ETA calculation
- **Deployment:** Multi-stage Docker (`Dockerfile`) + Render blueprint (`render.yaml`)

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model, trade-offs, deployment topology, and scaling path.

---

## Feature Status (Complete Audit vs `SPEC.md`)

| Requirement | Status | Implementation |
| --- | --- | --- |
| **M1** Auth & Roles | `DONE` | JWT auth (`customer`, `restaurant`, `rider`, `admin`), RBAC, Zod validation, uniform JSON error format |
| **M2** Order State Machine | `DONE` | `POST /api/orders` (`Idempotency-Key`), `GET /api/orders/:id`, `POST /api/orders/:id/status` with legal-only transitions, `order_events` audit trail, and atomic `dispatch_jobs` outbox insert on `READY` |
| **M3** Rider Locations | `DONE` | `POST /api/riders/:id/location` writes to Redis GEO with 60-second TTL heartbeat; silent riders go offline automatically |
| **M4** Async Dispatch Worker | `DONE` | Background `DispatchWorker` picks nearest online rider in radius, expires offers after 30s & re-offers, atomic `POST /api/riders/:id/offers/:offerId/accept` (zero double-assignment, enforces rider capacity) |
| **M5** Live Tracking (SSE + ETA) | `DONE` | `GET /api/orders/:id/track` (SSE) streams initial snapshot + real-time status, rider location, and dynamic ETA updates via ref-counted Redis Pub/Sub (`Authorization` header or `?token=` for `EventSource`) |
| **M6** Payments Webhook | `DONE` | `POST /api/payments/webhook` with raw-body HMAC-SHA256 verification (`timingSafeEqual`), 5-min replay protection, amount verification, event idempotency, and payment-before-accept guard |
| **M7** AI Support | `DONE` | `POST /api/support/ask` runs 5 real DB/Redis tool calls, classifies delay reasons for ops, enforces ownership, returns `404` for missing orders (never invents a status), optional Gemini/OpenAI phrasing with safe deterministic fallback |
| **Eval Hook** `POST /api/eval/actors` | `DONE` | Gated by `ENABLE_EVAL_HOOKS=true`; creates riders, restaurants, customers with tokens |
| **Eval Hook** `GET /api/riders/:id/offers` | `DONE` | Returns active non-expired offers (`offer_id`, `order_id`, `distance_km`, `expires_at`) |
| **OpenAPI** `/docs` | `DONE` | Live Swagger UI at `/docs` and OpenAPI spec at `/docs.json` |
| **G1** Dispatch Race-Condition Tests | `DONE` | Parallel double-accept, capacity overflow (`capacity=1`), and concurrent worker tick tests (`tests/phase3.test.ts`) |
| **G2** Load Simulator | `DONE` | `npm run simulate` runs **100 riders, 300 orders, 1,100 GPS pings** in **4.37s** — `300/300` delivered, **0 double-assignments**, **0 capacity violations** |
| **Bonus** Batching, Surge & Rate Limiting | `DONE` | 2-order route batching & surge-aware scoring (`src/modules/dispatch/scoring.ts`), `GET /api/dispatch/metrics`, and configurable per-IP rate limiting (`429 RATE_LIMIT_EXCEEDED`, `/health` & `/docs` exempt) |

---

## Required API Contract Summary

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Health + DB/Redis status |
| `GET` | `/docs` | Public | Swagger UI OpenAPI docs (`/docs.json` raw spec) |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Login and obtain JWT |
| `GET` | `/api/auth/me` | JWT | Current user profile |
| `POST` | `/api/eval/actors` | Eval Flag | Spawn riders, restaurants, customers with tokens (`ENABLE_EVAL_HOOKS=true`) |
| `POST` | `/api/orders` | JWT | Create order (supports `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | JWT | Read order + `order_events` audit history |
| `POST` | `/api/orders/:id/status` | JWT | Transition order status (strict state machine) |
| `GET` | `/api/orders/:id/track` | JWT / `?token=` | Live SSE tracking stream (status, rider location, ETA) |
| `POST` | `/api/payments/webhook` | HMAC (`X-Signature`) | Payment confirmation webhook (replay-safe, idempotent) |
| `POST` | `/api/riders/:id/location` | JWT | High-frequency rider GPS ping (Redis GEO + 60s TTL) |
| `GET` | `/api/riders/:id/offers` | JWT | List active non-expired offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | JWT | Atomic offer acceptance (capacity + single-assignment safe) |
| `GET` | `/api/dispatch/metrics` | Public | Live surge multiplier, demand/supply ratio & batched-rider count |
| `POST` | `/api/support/ask` | JWT | Tool-grounded order support & delay reason classification |

---

## Quick Local Setup

### 1. Install dependencies & configure `.env`
```bash
npm install
cp .env.example .env
```
Key variables in `.env.example`:
- `DATABASE_URL` — PostgreSQL connection string (`postgres://tomato:tomato_dev_password@localhost:5433/tomato_live`)
- `REDIS_URL` — Redis connection string (`redis://localhost:6379`)
- `JWT_SECRET` — strong random signing key
- `ENABLE_EVAL_HOOKS` — `true` for automated evaluation
- `PAYMENT_WEBHOOK_SECRET` — `whsec_aiopen_r2_test` for evaluation
- `RATE_LIMIT_ENABLED` / `RATE_LIMIT_MAX_REQUESTS` — configurable per-IP rate limiting

### 2. Start PostgreSQL & Redis (Docker)
```bash
docker compose up -d
```
*(PostgreSQL maps to host port `5433` to avoid colliding with any local Postgres on `5432`; Redis uses `6379`.)*

### 3. Run the server
```bash
# Development (hot reload)
npm run dev

# Production build
npm run build
npm start
```

### 4. Run automated tests & load simulator
```bash
npm run typecheck
npm run build
npm test
npm run simulate
```
Run simulator against a live server (backed by real PostgreSQL & Redis):
```bash
npx tsx scripts/simulate.ts --base-url=http://localhost:3000 --riders=100 --orders=300
```

#### Latest Simulator Benchmark (`100` riders × `300` orders)
- Orders created / ready / delivered: **`300 / 300 / 300`**
- Moving GPS pings sent: **`1,100`**
- Double-assignments: **`0`**
- Capacity violations: **`0`** (peak active per rider = `2`)
- Batched 2-order rides observed: **`145`**
- Total runtime: **`4.37 seconds`** *(target: ≤ 120 seconds)*

---

## Test Logins & Evaluation Actors
The recommended way to obtain fresh actors with valid JWTs is `POST /api/eval/actors` (enabled via `ENABLE_EVAL_HOOKS=true`):
```http
POST /api/eval/actors
Content-Type: application/json

{
  "riders": 3,
  "restaurants": 1,
  "customers": 2,
  "near": { "lat": 12.9716, "lng": 77.5946 },
  "rider_capacity": 2
}
```
Manual users can also register via `POST /api/auth/register` (with `role`: `customer`, `restaurant`, `rider`, or `admin`) and log in via `POST /api/auth/login` — e.g., register `{ "email": "demo-customer@example.com", "password": "password123", "name": "Demo Customer", "role": "customer" }`.

---

## Deployment Guide (Render + Neon + Upstash)
This repository ships with a multi-stage [Dockerfile](./Dockerfile) (`node:24-alpine`, non-root `node` user, `/health` check) and a [render.yaml](./render.yaml) blueprint:

1. Create a free **PostgreSQL** database on Neon (or Supabase / Render) and copy its `DATABASE_URL` (SSL is enabled automatically for cloud URLs).
2. Create a free **Redis** instance on Upstash and copy its `REDIS_URL` (`rediss://...` TLS is supported automatically).
3. In **Render**, create a new **Blueprint** (or Docker Web Service) pointing to this GitHub repo.
4. Confirm these environment variables are set:
   - `ENABLE_EVAL_HOOKS=true`
   - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
   - `JWT_SECRET=<auto-generated or strong random secret>`
   - `DATABASE_URL=<your Neon Postgres URL>`
   - `REDIS_URL=<your Upstash Redis URL>`
   - *(Optional)* `GEMINI_API_KEY` or `OPENAI_API_KEY` for natural LLM phrasing in `M7`
5. Wait for deploy to turn green and verify `GET https://<your-live-url>/health` and `GET https://<your-live-url>/docs` in an **incognito** window.

---

## AI Usage Log
- **Phase 1:** Scaffolded the TypeScript/Express backend, wired PostgreSQL (`pg`) and Redis (`ioredis`) adapters with `docker-compose.yml`, implemented JWT + RBAC auth, Zod validation, uniform error handling, `POST /api/eval/actors`, OpenAPI 3.0 docs at `/docs`, and Phase 1 tests. All tech-stack trade-offs were reviewed and approved before moving forward.
- **Phase 2:** Implemented the strict order state machine (`PLACED` → `ACCEPTED` → `READY` → `PICKED_UP` → `DELIVERED` / `CANCELLED`), idempotent order creation (`Idempotency-Key`), transactional `order_events` audit log, atomic `dispatch_jobs` outbox insert on `READY`, and HMAC-SHA256 payment webhook verification with replay protection and idempotency. Verified with Phase 2 tests.
- **Phase 3:** Implemented `POST /api/riders/:id/location` (Redis GEO + 60s TTL offline rule), `GET /api/riders/:id/offers`, background async `DispatchWorker` (`FOR UPDATE SKIP LOCKED` on Postgres, 30s timeout & re-offer), concurrency-safe `POST /api/riders/:id/offers/:offerId/accept` (atomic capacity + single-assignment guards), and G1 race-condition tests.
- **Phase 4:** Implemented `GET /api/orders/:id/track` (SSE) with dynamic ETA calculation (`eta.ts`), keep-alive heartbeats, `?token=` support for `EventSource`, and fixed Redis Pub/Sub cleanup to be reference-counted so closing one tab never disconnects another watcher on the same order. Verified with streaming SSE tests.
- **Phase 5:** Implemented `POST /api/support/ask` with 5 real DB/Redis tool calls, ops delay classification, ownership & anti-hallucination guards, and optional Gemini/OpenAI phrasing with verified-status check and deterministic fallback. Verified with Phase 5 tests.
- **Phase 6:** Implemented the G2 load simulator (`scripts/simulate.ts`), 2-order route batching & surge-aware scoring (`scoring.ts`), `GET /api/dispatch/metrics`, and configurable per-IP rate limiting (`rateLimit.ts`). Verified `20/20` tests passing and `100` riders × `300` orders simulation (`4.37s`, `0` double-assignments, `0` capacity violations).
- **Phase 7:** Completed final `SPEC.md` and git-history secret audit, added cloud SSL/TLS support for Neon/Upstash, created `Dockerfile`, `.dockerignore`, and `render.yaml`, and finalized `README.md` and `ARCHITECTURE.md`.

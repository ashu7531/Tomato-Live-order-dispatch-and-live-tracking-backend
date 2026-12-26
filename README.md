# Tomato Live — Order Dispatch & Live Tracking Backend

Order dispatch and live tracking backend designed for **50,000 orders/day** in a single city. Handles idempotent ordering, signed payment webhooks, high-frequency rider GPS ingestion, asynchronous queue-based dispatch with concurrency safety, real-time SSE tracking with dynamic ETA, and tool-grounded support chat with automated delay classification.

> **Interactive API Docs:** `/docs` (OpenAPI 3.0.3 JSON at `/docs.json`)  
> **Health Check:** `/health` (reports PostgreSQL & Redis connectivity)

---

## Tech Stack
- **Runtime & API:** Node.js (TypeScript) + Express + Zod validation
- **Primary Database:** PostgreSQL (`pg`) — ACID transactions, row-level locking (`FOR UPDATE SKIP LOCKED`), and transactional outbox *(falls back to built-in `node:sqlite` only when `DATABASE_URL` is unset for zero-daemon local unit tests)*
- **Hot Geospatial & Realtime Layer:** Redis (`ioredis`) — `GEOADD`/`GEOSEARCH` for nearby-rider queries, 60-second TTL offline detection, reference-counted Pub/Sub for live tracking *(falls back to in-memory adapter only when `REDIS_URL` is unset for tests)*
- **Async Dispatch:** Dedicated background `DispatchWorker` driven by the durable `dispatch_jobs` outbox (never inside HTTP request handlers)
- **Realtime Tracking:** Server-Sent Events (SSE) with dynamic ETA calculation
- **Deployment:** Multi-stage Docker (`Dockerfile`) + Render blueprint (`render.yaml`)

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model, engineering trade-offs, deployment topology, and scaling path.

---

## Feature Status

| Feature | Status | Details |
| --- | --- | --- |
| Auth & Role-Based Access | `DONE` | JWT auth (`customer`, `restaurant`, `rider`, `admin`), RBAC, Zod validation, uniform JSON error format |
| Order Lifecycle & State Machine | `DONE` | `POST /api/orders` (`Idempotency-Key`), `GET /api/orders/:id`, `POST /api/orders/:id/status` with legal-only transitions, `order_events` audit log, and atomic `dispatch_jobs` outbox insert on `READY` |
| Rider Location Ingestion | `DONE` | `POST /api/riders/:id/location` writes to Redis GEO with a 60-second TTL heartbeat; silent riders automatically go offline |
| Asynchronous Dispatch Worker | `DONE` | Background `DispatchWorker` picks nearest eligible rider in radius, expires unanswered offers after 30s & re-offers, atomic `POST /api/riders/:id/offers/:offerId/accept` (zero double-assignment, enforces rider capacity) |
| Live Tracking & Dynamic ETA | `DONE` | `GET /api/orders/:id/track` (SSE) streams initial snapshot + real-time status, rider coordinates, and recalculated ETA via ref-counted Redis Pub/Sub (`Authorization` header or `?token=` for `EventSource`) |
| Payment Webhooks | `DONE` | `POST /api/payments/webhook` with raw-body HMAC-SHA256 verification (`timingSafeEqual`), 5-minute replay protection, amount check, event idempotency, and payment-before-accept guard |
| Grounded AI Support & Delay Classification | `DONE` | `POST /api/support/ask` runs 5 real DB/Redis tool calls, classifies delay reasons for ops, enforces ownership, returns `404` for unknown orders, and supports optional Gemini/OpenAI phrasing with safe deterministic fallback |
| Route Batching & Surge Scoring | `DONE` | 2-order route batching and demand/supply surge multiplier (`src/modules/dispatch/scoring.ts`), plus live metrics at `GET /api/dispatch/metrics` |
| Rate Limiting | `DONE` | Configurable per-IP fixed-window limiter (`429 RATE_LIMIT_EXCEEDED`, `/health` and `/docs` exempt) |
| Concurrency & Load Testing | `DONE` | Race-condition integration tests (`tests/phase3.test.ts`) + load simulator (`npm run simulate`: **100 riders, 300 orders, 1,100 GPS pings** in **4.37s**, `0` double-assignments, `0` capacity violations) |
| Sandbox Actor Seeding | `DONE` | `POST /api/eval/actors` (gated by `ENABLE_EVAL_HOOKS=true`) and `GET /api/riders/:id/offers` |
| OpenAPI Documentation | `DONE` | Interactive Swagger UI at `/docs` and raw spec at `/docs.json` |

---

## API Reference Summary

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Health check + DB/Redis status |
| `GET` | `/docs` | Public | Swagger UI OpenAPI docs (`/docs.json` raw spec) |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Login and obtain JWT |
| `GET` | `/api/auth/me` | JWT | Current user profile |
| `POST` | `/api/eval/actors` | Env Flag | Seed test riders, restaurants, and customers with JWTs (`ENABLE_EVAL_HOOKS=true`) |
| `POST` | `/api/orders` | JWT | Create order (supports `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | JWT | Read order details + `order_events` audit history |
| `POST` | `/api/orders/:id/status` | JWT | Transition order status (strict state machine) |
| `GET` | `/api/orders/:id/track` | JWT / `?token=` | Live SSE tracking stream (status, rider location, ETA) |
| `POST` | `/api/payments/webhook` | HMAC (`X-Signature`) | Payment confirmation webhook (replay-safe, idempotent) |
| `POST` | `/api/riders/:id/location` | JWT | High-frequency rider GPS ping (Redis GEO + 60s TTL) |
| `GET` | `/api/riders/:id/offers` | JWT | List active non-expired offers for a rider |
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
- `ENABLE_EVAL_HOOKS` — enables `POST /api/eval/actors` sandbox actor seeding
- `PAYMENT_WEBHOOK_SECRET` — HMAC signing secret for `POST /api/payments/webhook`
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
Run the simulator against a live server (backed by real PostgreSQL & Redis):
```bash
npx tsx scripts/simulate.ts --base-url=http://localhost:3000 --riders=100 --orders=300
```

#### Latest Simulator Benchmark (`100` riders × `300` orders)
- Orders created / ready / delivered: **`300 / 300 / 300`**
- Moving GPS pings sent: **`1,100`**
- Double-assignments: **`0`**
- Capacity violations: **`0`** (peak active per rider = `2`)
- Batched 2-order rides observed: **`145`**
- Total runtime: **`4.37 seconds`**

---

## Test Accounts & Sandbox Actors
When `ENABLE_EVAL_HOOKS=true`, you can quickly seed fresh actors with valid JWTs via:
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
Users can also be created directly via `POST /api/auth/register` (`role`: `customer`, `restaurant`, `rider`, or `admin`) and authenticated via `POST /api/auth/login` — e.g. `{ "email": "demo-customer@example.com", "password": "password123", "name": "Demo Customer", "role": "customer" }`.

---

## Deployment Guide (Render + Neon + Upstash)
This repository ships with a multi-stage [Dockerfile](./Dockerfile) (`node:24-alpine`, non-root `node` user, `/health` check) and a [render.yaml](./render.yaml) blueprint:

1. Create a managed **PostgreSQL** database (e.g., Neon, Supabase, or Render) and copy its `DATABASE_URL` (SSL is enabled automatically for cloud hosts).
2. Create a managed **Redis** instance (e.g., Upstash) and copy its `REDIS_URL` (`rediss://...` TLS is supported automatically).
3. In **Render**, create a new **Blueprint** (or Docker Web Service) connected to this GitHub repository.
4. Configure these environment variables:
   - `ENABLE_EVAL_HOOKS=true`
   - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
   - `JWT_SECRET=<auto-generated or strong random secret>`
   - `DATABASE_URL=<your PostgreSQL URL>`
   - `REDIS_URL=<your Redis URL>`
   - *(Optional)* `GEMINI_API_KEY` or `OPENAI_API_KEY` for natural LLM phrasing in `/api/support/ask`
5. Once deployed, verify `GET https://<your-live-url>/health` returns `"status": "ok"` and `GET https://<your-live-url>/docs` loads cleanly.

---

## AI Usage Log
- **Project setup & auth:** Used AI assistant to scaffold the TypeScript/Express backend, wire PostgreSQL (`pg`) and Redis (`ioredis`) adapters with `docker-compose.yml`, implement JWT + RBAC auth, Zod validation, uniform error handling, sandbox actor seeding, OpenAPI 3.0 docs at `/docs`, and initial tests. Architecture trade-offs (modular monolith, Postgres ACID ledger, Redis GEO + TTL, SSE, deferred Go extraction) were reviewed before implementation.
- **Orders & payments:** Implemented the strict order state machine (`PLACED` → `ACCEPTED` → `READY` → `PICKED_UP` → `DELIVERED` / `CANCELLED`), idempotent order creation (`Idempotency-Key`), transactional `order_events` audit log, atomic `dispatch_jobs` outbox insert on `READY`, and raw-body HMAC-SHA256 payment webhook verification with replay protection and idempotency.
- **Rider locations & dispatch:** Implemented `POST /api/riders/:id/location` (Redis GEO + 60s TTL offline detection), `GET /api/riders/:id/offers`, background async `DispatchWorker` (`FOR UPDATE SKIP LOCKED` on Postgres, 30s timeout & re-offer), atomic `POST /api/riders/:id/offers/:offerId/accept`, and concurrent race-condition tests.
- **Live tracking (SSE):** Implemented `GET /api/orders/:id/track` with dynamic ETA calculation (`eta.ts`), keep-alive heartbeats, `?token=` support for `EventSource`, and reference-counted Redis Pub/Sub subscriptions so closing one tab never disconnects other watchers on the same order.
- **AI support:** Implemented `POST /api/support/ask` with 5 real DB/Redis tool calls, ops delay classification, ownership & anti-hallucination guards, and optional Gemini/OpenAI phrasing with verified-status validation and deterministic fallback.
- **Load simulator & dispatch optimizations:** Built `scripts/simulate.ts` (100 moving riders × 300 orders), 2-order route batching and surge-aware scoring (`scoring.ts`), `GET /api/dispatch/metrics`, and configurable per-IP rate limiting (`rateLimit.ts`).
- **Containerization & docs:** Added cloud SSL/TLS support for Neon/Upstash, `Dockerfile`, `.dockerignore`, `render.yaml`, and finalized `README.md` and `ARCHITECTURE.md` after a secret & git-history check.

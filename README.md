# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for **Tomato Live** (India AI Open Round 2): an order dispatch and live tracking platform designed for **50,000 orders/day** in a single city.

> Interactive API documentation is served at **`/docs`** (OpenAPI JSON at **`/docs.json`**).

---

## Tech Stack
- **Runtime & API:** Node.js (TypeScript) + Express + Zod validation
- **Primary Database:** PostgreSQL (`pg`) — ACID transactions & row-level locking for zero double-assignment *(falls back to built-in `node:sqlite` only when `DATABASE_URL` is unset for fast local unit tests)*
- **Hot Geospatial & Realtime Layer:** Redis (`ioredis`) — `GEOADD`/`GEOSEARCH` for nearby-rider queries, 60-second TTL offline detection, Pub/Sub for live tracking fan-out *(falls back to in-memory adapter only when `REDIS_URL` is unset for tests)*
- **Realtime Tracking:** Server-Sent Events (SSE)
- **API Docs:** OpenAPI 3.0.3 via Swagger UI (`/docs`)

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model, and engineering trade-offs.

---

## Feature Status

| Requirement | Status | Details |
| --- | --- | --- |
| **M1** Auth & Roles | `DONE` | JWT auth (`customer`, `restaurant`, `rider`, `admin`), RBAC, Zod validation, consistent JSON error format |
| **Eval Hook** `POST /api/eval/actors` | `DONE` | Gated by `ENABLE_EVAL_HOOKS=true`; creates riders, restaurants, customers with tokens |
| **OpenAPI** `/docs` | `DONE` | Live Swagger UI at `/docs` and spec at `/docs.json` |
| **DB & Redis Foundation** | `DONE` | PostgreSQL + Redis adapters with `docker-compose.yml` |
| **M2** Order State Machine | `DONE` | `POST /api/orders` (`Idempotency-Key`), `GET /api/orders/:id`, `POST /api/orders/:id/status` with strict lifecycle + audit trail + outbox dispatch job on `READY` |
| **M6** Payments Webhook (HMAC-SHA256) | `DONE` | `POST /api/payments/webhook` with raw-body HMAC verification, `timingSafeEqual`, replay protection, idempotency, and payment-before-accept guard |
| **M3** Rider Locations (60s offline) | `DONE` | `POST /api/riders/:id/location` writes to Redis GEO with 60-second TTL heartbeat; silent riders go offline automatically |
| **M4** Async Dispatch Worker | `DONE` | Background `DispatchWorker` polls `dispatch_jobs`, picks nearest online rider in radius, expires offers after 30s & re-offers, atomic accept (`POST /api/riders/:id/offers/:offerId/accept`) with zero double-assignment & capacity guard |
| **G1** Dispatch Race-Condition Tests | `DONE` | Parallel double-accept, capacity overflow (`capacity=1`), and concurrent worker tick tests in `tests/phase3.test.ts` |
| **M5** Live Tracking (SSE + ETA) | `DONE` | `GET /api/orders/:id/track` (SSE) streams initial snapshot + real-time status, rider location, and dynamic ETA updates via ref-counted Redis Pub/Sub (supports `Authorization` header and `?token=` for `EventSource`) |
| **M7** AI Support (`POST /api/support/ask`) | `DONE` | Answers "where is my order?" & "why is it late?" via 5 real DB/Redis tool calls, classifies delay reasons for ops (`PAYMENT_PENDING`, `RESTAURANT_ACCEPT_DELAY`, `KITCHEN_PREP_DELAY`, `NO_RIDER_FOUND`, `OFFER_TIMEOUT_RETRY`, `RIDER_OFFLINE`, `TRANSIT_DELAY`), never fabricates statuses, optional Gemini/OpenAI phrasing with safe grounded fallback |
| **G2** Load Simulator (100 riders, 200–300 orders) | `DONE` | `npm run simulate` ran **100 riders, 300 orders, 1,100 GPS pings** in **4.37s** — `300/300` delivered, **0 double-assignments**, **0 capacity violations** |
| **Bonus** Batching, Surge & Rate Limiting | `DONE` | 2-order route batching (`scoring.ts`), surge-aware assignment & `GET /api/dispatch/metrics`, per-IP rate limiting (`429 RATE_LIMIT_EXCEEDED`, `/health` & `/docs` exempt) |

---

## Quick Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
Copy `.env.example` to `.env` and fill in values (never commit `.env`):
```bash
cp .env.example .env
```
Key variables in `.env.example`:
- `DATABASE_URL` — PostgreSQL connection string (matches `docker-compose.yml`)
- `REDIS_URL` — Redis connection string (matches `docker-compose.yml`)
- `JWT_SECRET` — secret key used to sign JWTs
- `ENABLE_EVAL_HOOKS` — set `true` to enable `POST /api/eval/actors`
- `PAYMENT_WEBHOOK_SECRET` — HMAC secret (`whsec_aiopen_r2_test` for evaluation)

### 3. Start PostgreSQL & Redis (Docker)
```bash
docker compose up -d
```
*(PostgreSQL is mapped to host port `5433` by default to avoid clashing with any local Postgres on `5432`; Redis runs on `6379`.)*

### 4. Run the server
```bash
# Development (hot reload)
npm run dev

# Production build
npm run build
npm start
```
Health check: `GET http://localhost:3000/health`  
API docs: `http://localhost:3000/docs`

### 5. Run automated tests
Tests run cleanly with zero external daemons required (in-memory SQLite + in-memory geo cache):
```bash
npm run typecheck
npm run build
npm test
```

---

## Test Logins & Actor Creation
During evaluation (when `ENABLE_EVAL_HOOKS=true`), create fresh riders, restaurants, and customers with JWT tokens via:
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
Manual users can also be registered via `POST /api/auth/register` and signed in via `POST /api/auth/login`. *(Seeded demo logins will be finalized in Phase 7.)*

---

## AI Usage Log
- **Phase 1:** Used AI assistant to scaffold the TypeScript/Express project, configure PostgreSQL (`pg`) and Redis (`ioredis`) adapters with `docker-compose.yml`, implement JWT + RBAC auth, Zod validation, uniform error handling, `POST /api/eval/actors`, OpenAPI 3.0 docs at `/docs`, and Phase 1 integration tests. All architecture decisions (modular monolith, Postgres ACID ledger, Redis GEO + TTL, SSE, deferred Go extraction) were reviewed and approved before moving forward.
- **Phase 2:** Used AI assistant to implement the strict order state machine (`PLACED` → `ACCEPTED` → `READY` → `PICKED_UP` → `DELIVERED` / `CANCELLED`), idempotent order creation (`Idempotency-Key`), transactional `order_events` audit trail, atomic `dispatch_jobs` outbox insert on `READY`, and HMAC-SHA256 payment webhook verification with replay protection and idempotency. Verified with automated Phase 2 integration tests.
- **Phase 3:** Used AI assistant to implement `POST /api/riders/:id/location` (Redis GEO + 60s TTL offline rule), `GET /api/riders/:id/offers`, the background async `DispatchWorker` (`FOR UPDATE SKIP LOCKED` on Postgres, 30s offer timeout & re-offer to next nearest rider), and concurrency-safe `POST /api/riders/:id/offers/:offerId/accept` (atomic capacity increment + conditional order assignment). Added G1 race-condition integration tests.
- **Phase 4:** Used AI assistant to implement `GET /api/orders/:id/track` (Server-Sent Events) with real-time order status, live rider coordinates (Redis cache with DB fallback), dynamic ETA estimation (`eta.ts`), keep-alive heartbeats, `?token=` support for browser `EventSource`, and a bug fix making Redis Pub/Sub subscriptions reference-counted so closing one tab never cuts off another watcher on the same order. Verified with streaming SSE integration tests.
- **Phase 5:** Used AI assistant to implement `POST /api/support/ask` with 5 real DB/Redis tool calls (`get_order_status`, `get_order_timeline`, `get_dispatch_info`, `get_rider_and_eta`, `classify_delay_reason`), ops delay classification, ownership & anti-hallucination guards, and optional Gemini/OpenAI phrasing that validates the real order status is preserved and safely falls back to a deterministic tool-grounded responder. Verified with Phase 5 integration tests.
- **Phase 6:** Used AI assistant to implement the G2 load simulator (`scripts/simulate.ts` supporting both self-contained and `--base-url` live Postgres/Redis runs), plus all 3 bonus features: 2-order route batching and surge-aware scoring (`src/modules/dispatch/scoring.ts`), live fleet/surge metrics (`GET /api/dispatch/metrics`), and configurable per-IP rate limiting (`src/middleware/rateLimit.ts`). Verified with Phase 6 tests (`20/20` passing) and full `100` riders × `300` orders simulation (`4.37s`, `0` double-assignments, `0` capacity violations).

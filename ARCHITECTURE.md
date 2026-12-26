# Tomato Live — Architecture

This document describes the architecture, data model, key technical trade-offs, and scaling plan for **Tomato Live** (designed for **50,000 orders/day** in a single city).

---

## System Overview

```mermaid
flowchart LR
    Client["Customer / Restaurant / Rider Apps"] -->|HTTPS REST| API["Order & Auth API (TypeScript / Express)"]
    Client -->|SSE /api/orders/:id/track| Gateway["Realtime Gateway (SSE)"]
    API -->|ACID Transactions| PG["PostgreSQL (Orders, Payments, Offers, Audit)"]
    API -->|GEOADD / Heartbeat TTL| Redis["Redis (GEO Index, TTL, Pub/Sub)"]
    API -.->|Async Job Outbox| Worker["Async Dispatch Worker"]
    Worker -->|GEOSEARCH nearby riders| Redis
    Worker -->|Atomic offer & assignment| PG
    Worker -->|Publish updates| Redis
    Redis -->|Pub/Sub fan-out| Gateway
    PaymentGW["Payment Provider"] -->|HMAC Webhook| API
```

### Core Flow
1. **Order API** handles authentication, validation, order creation (`Idempotency-Key`), strict state transitions (`PLACED` → `ACCEPTED` → `READY` → `PICKED_UP` → `DELIVERED` / `CANCELLED`), and HMAC-SHA256 payment webhooks (with replay protection and idempotency). Orders can only move to `ACCEPTED` after `payment_status = 'SUCCEEDED'`. Moving to `READY` writes a `dispatch_jobs` outbox row in the same database transaction.
2. **Rider location ingestion** writes 5-second GPS pings into **Redis GEO** with a **60-second TTL** so silent riders automatically drop offline without bloating PostgreSQL.
3. **Async dispatch worker** (never inside the HTTP request handler) picks up `READY` orders from the durable queue, computes a live **surge multiplier** from demand vs supply, scores nearby online riders from Redis using **distance + 2-order route batching + surge load balancing** (capping pending offers to remaining rider capacity so no single rider is flooded), offers the order with a **30-second timeout**, and safely commits acceptance inside a PostgreSQL transaction so two workers can never double-assign the same order or exceed rider capacity.
4. **Realtime gateway (SSE)** (`GET /api/orders/:id/track`) subscribes to reference-counted Redis Pub/Sub channels (`order:<id>`), sends an initial snapshot, and streams live status, rider coordinates, and recalculated ETA updates over standard HTTP. Keep-alive heartbeats run every 15s and `X-Accel-Buffering: no` prevents reverse proxies from buffering updates.
5. **AI Support (`POST /api/support/ask`)** runs 5 real read-only tools against PostgreSQL and Redis (`get_order_status`, `get_order_timeline`, `get_dispatch_info`, `get_rider_and_eta`, `classify_delay_reason`), classifies delay reasons for ops, and never invents an order status (returning `404` for unknown orders and enforcing strict ownership checks). Optional LLM phrasing (`GEMINI_API_KEY` / `OPENAI_API_KEY`) only rewords verified tool output and falls back deterministically if unset or unavailable.
6. **API protection (Rate Limiting)** runs a configurable per-IP fixed-window limiter (`429 RATE_LIMIT_EXCEEDED` with `Retry-After` & `X-RateLimit-*` headers) while exempting `/health` and `/docs`. *(In a multi-replica deployment, counters move into Redis via `INCR` + `EXPIRE`.)*

---

## Data Model (PostgreSQL)

| Table | Purpose | Key Constraints / Indexes |
| --- | --- | --- |
| `users` | Accounts for `customer`, `restaurant`, `rider`, `admin` | `UNIQUE(email)`, role `CHECK` |
| `restaurants` | Restaurant locations and owner link | `FK(owner_user_id -> users.id)` |
| `riders` | Rider capacity, active order count, latest coords | `UNIQUE(user_id)`, `CHECK(active_orders_count >= 0)`, index on `(is_online, last_seen_at)` |
| `orders` | Core order lifecycle & delivery destination | `UNIQUE(idempotency_key)`, status `CHECK`, indexes on `status`, `customer_id`, `rider_id` |
| `order_events` | Immutable audit trail of every status transition | `FK(order_id -> orders.id)` |
| `payments` | Processed payment webhook records (idempotent) | `UNIQUE(event_id)` |
| `dispatch_jobs` | Durable async dispatch queue (outbox pattern) | `UNIQUE(order_id)`, index on `(status, next_run_at)` |
| `dispatch_offers` | Rider offers with expiry & response tracking | `UNIQUE(order_id, rider_id)`, index on `(rider_id, status)` |

---

## Key Decisions & Trade-Offs

| Decision | Why We Chose It | Alternative Rejected (for Day 1) |
| --- | --- | --- |
| **Modular monolith + separate worker** | Clean internal modules with zero distributed-network overhead while keeping dispatch strictly outside HTTP handlers. | Full microservices split (premature complexity for a single-city v1). |
| **Node.js + TypeScript (Express)** | Workload is heavily I/O-bound (DB queries, Redis GEO, SSE streams, webhooks, AI tool calls). TypeScript gives compile-time safety and fast iteration. | **Java (Spring Boot):** heavier boilerplate for a small team. **Go:** stronger for extreme CPU/tail-latency scale, saved for targeted extraction later. **Python:** weaker raw streaming concurrency density per core. |
| **PostgreSQL as source of truth** | Strict ACID transactions and row-level locking prevent double-assignment and capacity overruns across parallel workers. | **SQLite** (single-writer lock; kept only as a zero-daemon test fallback). **MongoDB** (harder multi-document transactional invariants). |
| **Redis GEO + 60s TTL + Pub/Sub** | Keeps high-frequency 5-second GPS writes out of PostgreSQL, provides fast radius lookups, and handles offline expiry cleanly. | Writing every GPS ping directly to PostgreSQL (unnecessary MVCC/WAL churn). |
| **Durable async queue (no `setTimeout`)** | Dispatch survives restarts and supports retries and 30-second offer expiry cleanly. | Running dispatch inline in the HTTP handler or using in-memory timers. |
| **SSE for live tracking** | Customer tracking is one-way (server → client), works over standard HTTP/proxies, and has built-in auto-reconnect. | WebSockets (extra full-duplex complexity not needed for read-only tracking). |
| **Deferred Kafka** | At 50k orders/day (~5–15 peak orders/sec), a durable queue + Redis Pub/Sub is far simpler to operate reliably. | Apache Kafka (justified only at multi-team, millions-of-events scale). |

---

## Scaling Path (Beyond 50,000 Orders/Day)
TypeScript + PostgreSQL + Redis scales comfortably well past 50k orders/day (to hundreds of thousands/day) via horizontal scaling:
1. **Horizontal app & worker replicas** behind a load balancer.
2. **Database tuning first:** targeted indexes, connection pooling, PostgreSQL read replicas, and Redis scaling (including moving rate-limit counters to Redis `INCR` + `EXPIRE`).
3. **Targeted Go extraction (at millions/day):** move only the hottest path (high-frequency GPS ingestion & dispatch engine) into **Go** for lower memory and tighter `p99` latency — without rewriting the entire platform.
4. **Event bus & analytics:** add **Kafka** when multiple downstream teams need durable event replay, and **ClickHouse** for real-time ops/ETA analytics.

---

## Production Deployment Topology
- **Web Service & Worker:** Single Docker container (`Dockerfile`, `node:24-alpine`, non-root `node` user) deployed on **Render** via `render.yaml` (`healthCheckPath: /health`).
- **Managed PostgreSQL:** Neon / Supabase / Render Postgres (`DATABASE_URL` with automatic SSL for cloud hosts).
- **Managed Redis:** Upstash Redis (`REDIS_URL` with automatic `rediss://` TLS).
- **Sandbox & Webhook Flags:** `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET` (configured via environment variables).

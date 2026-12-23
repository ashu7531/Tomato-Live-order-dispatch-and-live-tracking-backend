# Tomato Live — Specification (Immutable Source of Truth)

- **Project:** Tomato Live — order dispatch and live tracking backend (50,000 orders/day in one city).
- **Target Deadline:** 26 Dec, 11:59 PM IST (Rules page states 26 Dec; Dashboard states Sun 27 Dec, 11:59 PM IST — target 26 Dec to be safe).
- **Live Link Uptime:** Must work in incognito without manual intervention until 31 Jan.
- **Scoring:** 100 core pts + up to 30 bonus (capped at 100). Final score = 50% live automated tests + 50% proctored AI walkthrough (15–20 min, camera & mic on).
- **Repo Rules:** Fresh public GitHub repo created after 21 Dec, 12 AM; commits spread across build days; zero secrets in repo or git history.
- **Architecture:** Order API, **async dispatch worker driven by a queue (NEVER inside the HTTP request handler)**, rider location ingestion (pings every 5 seconds), realtime gateway (SSE or WebSocket). One deployable with clear modules is fine.

## Required API Contract (KEEP EXACT — DO NOT RENAME)
- `POST /api/orders` (with `Idempotency-Key` header)
- `POST /api/orders/:id/status`
- `POST /api/riders/:id/location`
- `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/orders/:id`
- `GET /api/orders/:id/track` (SSE) or documented WebSocket channel
- `POST /api/support/ask` (M7 AI support)
- OpenAPI docs at `/docs`

## Automated Test Hooks (KEEP EXACT)
1. `POST /api/eval/actors` (enabled via env flag e.g. `ENABLE_EVAL_HOOKS=true`)
   - Request: `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}`
   - Response: `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`
2. `GET /api/riders/:id/offers`
   - Response: `{"offers": [{"offer_id", "order_id"}]}`
3. `POST /api/payments/webhook`
   - Body: `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`
   - Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
   - Deployment webhook secret: `whsec_aiopen_r2_test`
4. Order JSON must always include `id`, `status`, and `total`.

## Mandatory Requirements (M1–M7)
- **M1 Auth & Roles:** customer, restaurant, rider, admin (JWT), input validation, consistent error format.
- **M2 Order State Machine:** legal transitions only (`PLACED` -> `ACCEPTED` -> `READY` -> `PICKED_UP` -> `DELIVERED`, plus cancellation rules). Idempotent order creation.
- **M3 Rider Locations:** high-frequency pings stored efficiently (Redis GEO, PostGIS, or similar). Riders silent for 60 seconds go offline.
- **M4 Dispatch:** when order is `READY`, enqueue async dispatch job to offer to nearest available rider in radius. Accept within 30 seconds or move to next rider. Safe under parallel dispatch: zero double-assignment, never exceed rider capacity.
- **M5 Live Tracking:** real-time status, rider location, and updating ETA.
- **M6 Payments:** verify HMAC-SHA256 webhook signature (reject forged & replayed), process idempotently, accept order only after payment succeeds.
- **M7 AI Support:** `POST /api/support/ask` answers "where is my order?" and "why is it late?" from real DB data via tool calls (never inventing a status). Classify delay reasons for ops.

## Good to Have & Bonus (+30 max)
- **G1:** Integration tests for dispatch race conditions.
- **G2:** Simulator script creating 200 orders and 100 moving riders.
- **Bonus:** Batching 2 orders on one route, surge-aware assignment, rate limiting.

## Evaluation Targets
- Simulator: 100 riders, 300 orders in 2 minutes, zero double assignment (20 pts).
- Required Public Docs: `README.md` (setup, `.env.example`, test logins, feature status, AI usage log) and `ARCHITECTURE.md` (diagram, data model, trade-offs).

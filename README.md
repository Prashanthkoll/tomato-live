# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for city-scale food delivery: idempotent orders, strict state machine, high-frequency rider GPS ingestion, async race-safe dispatch queue, real-time SSE tracking with live ETA, HMAC-signed payment webhooks, and grounded AI support.

> **Live Control-Room Dashboard:** `GET /dashboard` (interactive city map, SSE tracker, HMAC webhook tester, 5x race button & AI support chat)  
> **Interactive OpenAPI Docs:** `GET /docs` (OpenAPI 3.1 JSON at `/docs/json`)  
> **Architecture Walkthrough:** See [ARCHITECTURE.md](./ARCHITECTURE.md)

## Quick Start

```bash
npm install
cp .env.example .env
npm run dev          # Starts on http://localhost:3000
```

Production build:
```bash
npm run build
npm start
```

Tests & Load Simulator:
```bash
npm test             # Integration & dispatch race test suite (Vitest)
npm run simulate     # Spawns 100 moving riders & 300 orders; verifies 0 double assigns
```

## API Contract

| Method | Endpoint | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | Public | Register (`customer`, `restaurant`, `rider`, `admin`) |
| `POST` | `/api/auth/login` | Public | Obtain JWT token |
| `POST` | `/api/orders` | `customer`/`admin` | Create order (requires `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Role-scoped | Order JSON (`id`, `status`, `total`, timeline, ETA) |
| `POST` | `/api/orders/:id/status` | Role-scoped | Transition state (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, `CANCELLED`) |
| `GET` | `/api/orders/:id/track` | Bearer or `?token=` | **SSE stream** (`snapshot`, `status`, `location`, `eta`, `offer`, `ping`) |
| `POST` | `/api/riders/:id/location` | `rider`/`admin` | GPS ping (`lat`, `lng`, `heading?`, `speed?`) |
| `GET` | `/api/riders/:id/offers` | `rider`/`admin` | Active pending offers (`{ offers: [{ offer_id, order_id, ... }] }`) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`/`admin` | Atomic offer acceptance (30s timeout, capacity & single-assign enforced) |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | `rider`/`admin` | Decline offer & immediately cascade to next rider |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC | Verify `t=<sec>,v1=<hmac(secret, "<t>.<raw>")>`, idempotent, replay-protected |
| `POST` | `/api/support/ask` | Authenticated | Tool-grounded answers + delay reason classification |
| `GET` | `/api/ops/delays` | `admin` | Delay classification breakdown across recent orders |
| `POST` | `/api/eval/actors` | `ENABLE_EVAL_HOOKS=true` | Seed test riders, restaurants, customers with JWTs |
| `GET` | `/health` | Public | Service health, online riders, dispatch queue stats |
| `GET` | `/api/metrics` | Public | Order counts, rider capacity, surge/batching counters |

## Live SSE Tracking Channel

Connect via `EventSource` or `curl -N`:
```bash
curl -N "http://localhost:3000/api/orders/<ORDER_ID>/track?token=<JWT>"
```
Events emitted:
- `snapshot`: initial order status, assigned rider, last known coordinates, ETA
- `status`: order state transitions & rider assignment
- `location`: live rider GPS updates with `distance_remaining_km` and `eta_seconds`
- `eta`: recomputed ETA updates
- `offer`: dispatch search/offer updates
- `ping`: heartbeat every 15 seconds

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `DB_PATH` | `./data/tomato.db` | SQLite file path (WAL mode) |
| `JWT_SECRET` | dev secret | Signing key for JWT auth tokens |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for payment webhooks |
| `PAYMENT_WEBHOOK_MAX_SKEW_SEC` | `300` | Replay protection window in seconds |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` |
| `RIDER_OFFLINE_AFTER_SEC` | `60` | Silence window before rider goes `OFFLINE` |
| `OFFER_TIMEOUT_SEC` | `30` | Dispatch offer expiration before cascading |
| `GEMINI_API_KEY` | *(optional)* | Enables Gemini LLM wording over tool results (deterministic fallback if unset) |
| `RATE_LIMIT_ENABLED` | `true` | Enables sliding-window rate limiter |

## Bonus Features Implemented

1. **Route Batching (2 orders/rider):** Riders with `active_orders === 1` and `capacity >= 2` can receive a second compatible order if pickup/dropoff detours stay within configured thresholds (`BATCH_MAX_PICKUP_DETOUR_KM`, `BATCH_MAX_DROPOFF_DETOUR_KM`).
2. **Surge-Aware Assignment:** Computes neighborhood demand/supply ratio (`READY` unassigned orders vs. online available riders), applies surge multipliers (`1.0x` → `1.8x`), and expands dispatch radius (`5 km` → `10 km`).
3. **Rate Limiting:** Per-endpoint sliding-window rate limiter returning `429 RATE_LIMITED` with `X-RateLimit-*` and `Retry-After` headers.

## Deployment (Render / Docker)

One-click Blueprint using [`render.yaml`](./render.yaml) and [`Dockerfile`](./Dockerfile):
1. Push this repo to a **public GitHub repository**.
2. In Render, create a new **Web Service** from the repo (Docker auto-detected) or use Blueprint (`render.yaml`).
3. Confirm env vars: `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`, and optional `GEMINI_API_KEY`.
4. Verify live health at `https://<your-service>.onrender.com/health` and Swagger docs at `/docs`.

## Error Format

Every error returns a consistent envelope:
```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Illegal order transition from 'PLACED' to 'DELIVERED'",
    "details": { "from": "PLACED", "to": "DELIVERED", "allowed": ["ACCEPTED", "CANCELLED"] },
    "requestId": "req-1"
  }
}
```

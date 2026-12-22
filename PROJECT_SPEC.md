# Tomato Live — Compact Spec & Progress Tracker

Single source of truth to keep context minimal.

## Stack & Decisions
- Runtime: Node.js 22 + TypeScript + Fastify 5
- Storage: SQLite (`better-sqlite3`, WAL mode, `BEGIN IMMEDIATE` atomic tx)
- Spatial & Queue: In-memory cell-based Geo Grid (Haversine + 60s offline sweep) + async event-driven dispatch queue (`setImmediate` / queue worker, never inside HTTP handler)
- Realtime: Server-Sent Events (SSE) at `GET /api/orders/:id/track`
- AI Support: Gemini REST tool-calling (`GEMINI_API_KEY`) with deterministic grounded fallback
- Docs: Swagger UI at `/docs`, spec at `/docs/json`
- Env defaults: `PORT=3000`, `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`, `DB_PATH=./data/tomato.db`

## Required Contract (Exact)
- `POST /api/orders` (`Idempotency-Key` header) -> `{ id, status, total, ... }`
- `POST /api/orders/:id/status` -> state machine transition
- `POST /api/riders/:id/location` -> `{ lat, lng, heading?, speed? }`
- `GET /api/riders/:id/offers` -> `{ offers: [{ offer_id, order_id, ... }] }`
- `POST /api/riders/:id/offers/:offerId/accept` -> atomic assign (30s expiry, zero double assign, capacity enforced)
- `POST /api/riders/:id/offers/:offerId/reject` -> decline & cascade to next rider
- `GET /api/orders/:id` -> `{ id, status, total, ... }`
- `GET /api/orders/:id/track` -> SSE stream (`snapshot`, `status`, `location`, `eta`, `offer`, `ping`)
- `POST /api/eval/actors` (flag `ENABLE_EVAL_HOOKS=true`) -> `{ riders: [{id,token,capacity}], restaurants: [{id,token}], customers: [{id,token}] }`
- `POST /api/payments/webhook` -> raw body HMAC-SHA256 `X-Signature: t=<sec>,v1=<hex(secret, "<t>.<raw>")>`, secret `whsec_aiopen_r2_test`
- `POST /api/support/ask` -> grounded tool-calling answers + delay classification
- `GET /docs` -> OpenAPI Swagger UI
- `GET /health` -> health + queue/rider stats
- Bonus: Route batching (2 orders/rider), surge-aware multiplier & radius, sliding-window rate limiter

## Checklist
- [x] M1 Auth (JWT: customer, restaurant, rider, admin), Zod validation, unified error format
- [x] M2 Order state machine (`PLACED->ACCEPTED->READY->PICKED_UP->DELIVERED`, cancel rules), idempotent create
- [x] M3 Location store (in-memory geo grid + batched SQLite flush, 60s offline sweeper)
- [x] M4 Async dispatch queue, 30s offer timeout & cascade, atomic race-safe accept, capacity cap
- [x] M5 SSE tracking + live ETA (route-aware Haversine + traffic/speed factor)
- [x] M6 Payment webhook HMAC verify, 300s replay guard, idempotent event store, payment gate
- [x] M7 AI support tool-calling (never invents status) + delay reason classifier + `/api/ops/delays`
- [x] G1 Integration tests (dispatch races, state machine, webhook forgery/replay, idempotency, offline sweep, AI grounding)
- [x] G2 Load simulator (`scripts/simulate.ts`: 100 riders, 300 orders -> 16.63s, 0 double assigns, 0 capacity violations, 100 batched)
- [x] Bonus: Batching 2 orders, surge-aware assignment, rate limiting
- [x] Docs: `README.md`, `ARCHITECTURE.md`, `Dockerfile`, `render.yaml`, `.env.example`

## File Map
```
tomato-live/
  src/
    config.ts          # Env config & constants
    errors.ts          # AppError + unified error handler
    db.ts              # SQLite schema, WAL, helpers
    auth.ts            # JWT sign/verify, RBAC guards
    geo.ts             # In-memory spatial grid, Haversine, ETA, offline sweeper
    state-machine.ts   # Order transitions & cancellation rules
    events.ts          # In-memory pub/sub for SSE tracking
    queue.ts           # Async dispatch worker (offer, 30s timeout, cascade, batching, surge)
    payments.ts        # HMAC verify, replay guard, idempotent webhook handler
    support.ts         # Tool calls, delay classifier, Gemini + deterministic fallback
    rate-limit.ts      # Sliding-window rate limiter
    routes/
      auth.ts          # /api/auth/*
      orders.ts        # /api/orders/* + SSE /track
      riders.ts        # /api/riders/* (location, offers, accept, reject)
      payments.ts      # /api/payments/webhook
      support.ts       # /api/support/ask + /api/ops/delays
      eval.ts          # /api/eval/actors
      ops.ts           # /health, /api/metrics, /api/restaurants
    app.ts             # Fastify app builder + Swagger + raw body parser
    server.ts          # Entrypoint + background timers + graceful shutdown
  scripts/
    simulate.ts        # 100 riders, 300 orders concurrency simulator
  tests/
    tomato.test.ts     # Comprehensive integration tests (node:test / vitest)
  Dockerfile
  render.yaml
  README.md
  ARCHITECTURE.md
  PROJECT_SPEC.md
```

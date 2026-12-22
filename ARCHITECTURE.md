# Tomato Live — Architecture & Walkthrough Notes

This document explains how every module works and directly answers the key concurrency and scaling design decisions.

## High-Level Flow

```
Client / Restaurant / Rider
          │
          ▼
   Fastify API Layer (JWT RBAC, Zod validation, Rate Limiter, Raw Body capture)
     ├── /api/orders        ──► Order State Machine (SQLite WAL + Idempotency Key)
     ├── /api/payments      ──► HMAC-SHA256 + 300s Replay Guard + Webhook Event Table
     ├── /api/riders        ──► In-memory Spatial Grid (batched SQLite flush every 1s)
     ├── /api/orders/:id/track ─► SSE Gateway (TrackingEventBus pub/sub)
     ├── /api/support/ask   ──► Live DB Tools + Delay Classifier (+ Gemini optional)
     └── Async Dispatch Queue (never inside HTTP request!)
                │
                ▼
         setImmediate worker ──► Surge + Geo Radius + Batching ──► 30s Offer Timer
                                                                       │
                                                       Accept / Reject / Expire Cascade
```

## Module Map

- **`src/db.ts`**: SQLite schema (`WAL` mode, `foreign_keys = ON`, `busy_timeout = 5000`) with hard database-level invariants (`UNIQUE` idempotency key, `CHECK(active_orders <= capacity)`, partial unique index `uq_offers_one_accepted_per_order`).
- **`src/geo.ts`**: Cell-based in-memory spatial grid (`0.01°` ≈ `1.1 km` cells) for O(1) GPS ping ingestion and fast nearest-rider radius search using Haversine distance. Dirty entries are batch-flushed to SQLite once per second inside a single transaction.
- **`src/queue.ts`**: Decoupled async dispatch worker triggered via `setImmediate`. Ranks nearby online riders, supports 2-order route batching and surge-expanded radius, manages 30s offer timers, and performs atomic offer acceptance.
- **`src/state-machine.ts`**: Enforces legal status transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + `CANCELLED`) per role, gating `ACCEPTED` on `payment_status === 'SUCCEEDED'`.
- **`src/payments.ts`**: Verifies `X-Signature: t=<sec>,v1=<hex>` using constant-time `crypto.timingSafeEqual` against the raw JSON body captured before parsing, enforces 300s replay skew, and guarantees idempotent processing via `webhook_events.event_id` primary key.
- **`src/events.ts`**: Per-order `EventEmitter` pub/sub powering SSE live tracking (`/api/orders/:id/track`).
- **`src/support.ts`**: Runs 4 live DB tools (`get_order_status`, `get_order_timeline`, `get_eta_and_location`, `classify_delay_reason`). Uses Gemini with strict grounding instructions when `GEMINI_API_KEY` is set, otherwise a deterministic grounded responder over the exact same tool results.

## Key Walkthrough Questions

### 1. How do you prevent double assignment and capacity over-allocation?
Defense in depth across **three layers**:
1. **Serialized SQLite Write Transaction (`BEGIN IMMEDIATE`)**: `acceptOffer()` runs atomically inside `db.transaction(...).immediate()`, preventing check-then-act races between parallel HTTP requests.
2. **Conditional Atomic Updates**:
   - Rider slot: `UPDATE riders SET active_orders = active_orders + 1 WHERE id = ? AND status = 'ONLINE' AND active_orders < capacity` (must return `changes === 1`).
   - Order claim: `UPDATE orders SET assigned_rider_id = ? WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL` (must return `changes === 1`).
   If either check fails, the entire transaction rolls back cleanly.
3. **Database Schema Constraints**:
   - `CHECK(active_orders <= capacity)` on `riders`.
   - Partial unique index `uq_offers_one_accepted_per_order ON dispatch_offers(order_id) WHERE status = 'ACCEPTED'` makes two accepted offers for the same order physically impossible even if application logic had a bug.

### 2. What happens when a rider accepts after the 30-second timeout?
- Each pending offer carries `expires_at = offered_at + 30_000` and a scheduled timer (`setTimeout`) plus a 5-second background sweep safety net.
- If the timer fires first, the offer moves `PENDING → EXPIRED` and the order is immediately re-enqueued to offer the next nearest rider (excluding riders who already timed out or rejected).
- If the rider's accept HTTP request arrives at or after `expires_at` (even if the timer hasn't fired yet), `acceptOffer()` checks `now >= offer.expires_at` inside the `BEGIN IMMEDIATE` transaction, flips the offer to `EXPIRED`, commits, re-enqueues the order for cascading dispatch, and returns `409 OFFER_EXPIRED`.

### 3. How do high-frequency location writes scale?
- Every rider pings every 5s. Writing synchronously to disk per ping causes lock contention at high volume.
- `POST /api/riders/:id/location` updates the **in-memory spatial grid in O(1)** (updating only when a rider crosses a `~1.1 km` cell boundary) and marks the rider entry `dirty = true`.
- Once per second, `geo.flushDirty()` persists all dirty rider coordinates to SQLite in a **single batched transaction**.
- Every 5 seconds, `geo.sweepOffline()` marks riders silent for >60s as `OFFLINE`, removes them from the spatial grid, and immediately expires/cascades any pending offers they held.
- Only active orders assigned to that rider receive computed ETA & SSE broadcasts on each ping (O(active_orders_for_rider) ≤ 2).

### 4. How does scaling beyond one node work (what we'd do next)?
- Swap SQLite for **PostgreSQL** (`SELECT ... FOR UPDATE SKIP LOCKED` + partial unique index).
- Swap the in-memory `GeoStore` for **Redis GEO** (`GEOADD`/`GEOSEARCH`) with per-rider TTL keys (`EX 60`) for automatic offline expiry.
- Swap `TrackingEventBus` and `DispatchQueue` for **Redis Streams / BullMQ** + Pub/Sub so multiple stateless API and worker replicas can scale horizontally.

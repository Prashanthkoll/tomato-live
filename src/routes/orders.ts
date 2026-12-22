import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { makeAuthGuard } from "../auth.js";
import type { AppConfig } from "../config.js";
import { serializeOrder, type Db, type OrderRow, type OrderStatus, type RestaurantRow } from "../db.js";
import { AppError } from "../errors.js";
import type { TrackingEventBus } from "../events.js";
import { computeEtaSeconds, haversineKm, type GeoStore } from "../geo.js";
import type { DispatchQueue } from "../queue.js";
import type { SlidingWindowRateLimiter } from "../rate-limit.js";
import { assertLegalTransition } from "../state-machine.js";

const itemSchema = z.object({
  name: z.string().min(1).max(120).default("Item"),
  quantity: z.number().int().min(1).max(50).optional(),
  qty: z.number().int().min(1).max(50).optional(),
  price: z.number().nonnegative().optional(),
  unit_price: z.number().nonnegative().optional(),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(itemSchema).min(1),
  dropoff: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
  reason: z.string().max(300).optional(),
});

export function registerOrderRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  geo: GeoStore,
  bus: TrackingEventBus,
  dispatch: DispatchQueue,
  limiter: SlidingWindowRateLimiter,
) {
  const anyAuth = makeAuthGuard(config);
  const sseAuth = makeAuthGuard(config, { allowQueryToken: true });
  const createLimit = limiter.preHandler("orders_create", { max: 500, windowMs: 60_000 });

  // POST /api/orders (Idempotency-Key header)
  app.post(
    "/api/orders",
    {
      preHandler: [makeAuthGuard(config, { roles: ["customer", "admin"] }), createLimit],
      schema: {
        tags: ["Orders"],
        summary: "Create a new order (idempotent via Idempotency-Key header)",
        security: [{ bearerAuth: [] }],
        headers: {
          type: "object",
          properties: {
            "idempotency-key": { type: "string", description: "Unique key to prevent duplicate orders" },
          },
        },
        body: {
          type: "object",
          required: ["restaurant_id", "items"],
          properties: {
            restaurant_id: { type: "string" },
            items: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  quantity: { type: "integer", minimum: 1 },
                  price: { type: "number", minimum: 0 },
                },
              },
            },
            dropoff: {
              type: "object",
              properties: {
                lat: { type: "number" },
                lng: { type: "number" },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const body = createOrderSchema.parse(request.body);
      const headerKey = request.headers["idempotency-key"];
      const idempotencyKey =
        (typeof headerKey === "string" && headerKey.trim()) || body.idempotency_key?.trim() || null;

      if (!idempotencyKey) {
        throw new AppError(400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required");
      }

      const auth = request.auth!;
      const normalizedItems = body.items.map((item) => {
        const qty = item.quantity ?? item.qty ?? 1;
        const price = item.price ?? item.unit_price;
        if (price === undefined) {
          throw new AppError(400, "VALIDATION_ERROR", `Item '${item.name}' must include 'price'`);
        }
        return { name: item.name, quantity: qty, price: Number(price.toFixed(2)) };
      });

      const restaurant = db
        .prepare("SELECT * FROM restaurants WHERE id = ?")
        .get(body.restaurant_id) as RestaurantRow | undefined;
      if (!restaurant) {
        throw new AppError(404, "RESTAURANT_NOT_FOUND", `Restaurant '${body.restaurant_id}' not found`);
      }

      const dropoffLat = body.dropoff?.lat ?? body.delivery_lat ?? restaurant.lat + 0.008;
      const dropoffLng = body.dropoff?.lng ?? body.delivery_lng ?? restaurant.lng + 0.008;

      const canonicalPayload = JSON.stringify({
        customer_id: auth.sub,
        restaurant_id: body.restaurant_id,
        items: normalizedItems,
        dropoff: { lat: Number(dropoffLat.toFixed(6)), lng: Number(dropoffLng.toFixed(6)) },
      });
      const requestHash = crypto.createHash("sha256").update(canonicalPayload).digest("hex");

      // Fast idempotency check
      const existing = db
        .prepare("SELECT * FROM orders WHERE idempotency_key = ?")
        .get(idempotencyKey) as OrderRow | undefined;
      if (existing) {
        if (existing.request_hash && existing.request_hash !== requestHash) {
          throw new AppError(
            409,
            "IDEMPOTENCY_KEY_REUSED",
            "Idempotency-Key was already used with a different request payload",
          );
        }
        reply.header("Idempotent-Replayed", "true");
        return reply.status(200).send(serializeOrder(db, existing));
      }

      const subtotal = normalizedItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
      const distanceKm = haversineKm(restaurant.lat, restaurant.lng, dropoffLat, dropoffLng);
      const surge = dispatch.computeSurge(restaurant.lat, restaurant.lng);
      const baseDeliveryFee = Math.max(20, Math.round(25 + distanceKm * 8));
      const deliveryFee = Number((baseDeliveryFee * surge.multiplier).toFixed(2));
      const total = Number((subtotal + deliveryFee).toFixed(2));
      const etaSeconds = computeEtaSeconds(distanceKm, {
        prepRemainingSec: restaurant.avg_prep_sec,
        surgeMultiplier: surge.multiplier,
      });

      const now = Date.now();
      const orderId = `ord_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

      try {
        const tx = db.transaction(() => {
          db.prepare(
            `INSERT INTO orders (
              id, idempotency_key, request_hash, customer_id, restaurant_id, status, payment_status,
              items_json, subtotal, delivery_fee, surge_multiplier, total, dropoff_lat, dropoff_lng,
              eta_seconds, eta_at, promised_at, placed_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            orderId,
            idempotencyKey,
            requestHash,
            auth.sub,
            restaurant.id,
            JSON.stringify(normalizedItems),
            subtotal,
            deliveryFee,
            surge.multiplier,
            total,
            dropoffLat,
            dropoffLng,
            etaSeconds,
            now + etaSeconds * 1000,
            now + Math.max(etaSeconds + 600, 35 * 60) * 1000,
            now,
            now,
          );

          db.prepare(
            `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, payload_json, created_at)
             VALUES (?, 'ORDER_PLACED', NULL, 'PLACED', ?, ?, ?, ?)`,
          ).run(
            orderId,
            auth.sub,
            auth.role,
            JSON.stringify({ total, surge_multiplier: surge.multiplier, idempotency_key: idempotencyKey }),
            now,
          );
        });
        tx.immediate();
      } catch (err) {
        // Handle concurrent duplicate Idempotency-Key race cleanly via UNIQUE constraint
        const sqlErr = err as { code?: string };
        if (sqlErr.code === "SQLITE_CONSTRAINT_UNIQUE") {
          const dup = db
            .prepare("SELECT * FROM orders WHERE idempotency_key = ?")
            .get(idempotencyKey) as OrderRow | undefined;
          if (dup) {
            if (dup.request_hash && dup.request_hash !== requestHash) {
              throw new AppError(
                409,
                "IDEMPOTENCY_KEY_REUSED",
                "Idempotency-Key was already used with a different request payload",
              );
            }
            reply.header("Idempotent-Replayed", "true");
            return reply.status(200).send(serializeOrder(db, dup));
          }
        }
        throw err;
      }

      const created = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow;
      return reply.status(201).send(serializeOrder(db, created));
    },
  );

  // GET /api/orders
  app.get(
    "/api/orders",
    {
      preHandler: [anyAuth],
      schema: {
        tags: ["Orders"],
        summary: "List orders visible to the authenticated role",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const auth = request.auth!;
      let rows: OrderRow[];
      if (auth.role === "admin") {
        rows = db.prepare("SELECT * FROM orders ORDER BY placed_at DESC LIMIT 100").all() as OrderRow[];
      } else if (auth.role === "customer") {
        rows = db
          .prepare("SELECT * FROM orders WHERE customer_id = ? ORDER BY placed_at DESC LIMIT 100")
          .all(auth.sub) as OrderRow[];
      } else if (auth.role === "restaurant") {
        rows = db
          .prepare("SELECT * FROM orders WHERE restaurant_id = ? ORDER BY placed_at DESC LIMIT 100")
          .all(auth.actorId) as OrderRow[];
      } else {
        rows = db
          .prepare("SELECT * FROM orders WHERE assigned_rider_id = ? ORDER BY placed_at DESC LIMIT 100")
          .all(auth.actorId) as OrderRow[];
      }
      return { orders: rows.map((r) => serializeOrder(db, r)) };
    },
  );

  // GET /api/orders/:id
  app.get(
    "/api/orders/:id",
    {
      preHandler: [anyAuth],
      schema: {
        tags: ["Orders"],
        summary: "Get order details and timeline",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;
      if (!order) {
        throw new AppError(404, "ORDER_NOT_FOUND", `Order '${id}' not found`);
      }

      assertCanViewOrder(db, request.auth!, order);
      return serializeOrder(db, order);
    },
  );

  // POST /api/orders/:id/status
  app.post(
    "/api/orders/:id/status",
    {
      preHandler: [anyAuth],
      schema: {
        tags: ["Orders"],
        summary: "Transition order status through the state machine",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["status"],
          properties: {
            status: {
              type: "string",
              enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
            },
            reason: { type: "string" },
          },
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = updateStatusSchema.parse(request.body);
      const auth = request.auth!;
      const now = Date.now();

      const outcome = db.transaction(() => {
        const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;
        if (!order) {
          throw new AppError(404, "ORDER_NOT_FOUND", `Order '${id}' not found`);
        }

        // Ownership checks by role
        if (auth.role === "customer" && order.customer_id !== auth.sub) {
          throw new AppError(403, "FORBIDDEN", "Cannot modify another customer's order");
        }
        if (auth.role === "restaurant" && order.restaurant_id !== auth.actorId) {
          throw new AppError(403, "FORBIDDEN", "Cannot modify another restaurant's order");
        }
        if (auth.role === "rider" && order.assigned_rider_id !== auth.actorId) {
          throw new AppError(403, "FORBIDDEN", "Only the assigned rider can update this order");
        }

        assertLegalTransition({
          from: order.status,
          to: body.status as OrderStatus,
          role: auth.role,
          paymentStatus: order.payment_status,
          assignedRiderId: order.assigned_rider_id,
        });

        const colMap: Partial<Record<OrderStatus, string>> = {
          ACCEPTED: "accepted_at",
          READY: "ready_at",
          PICKED_UP: "picked_up_at",
          DELIVERED: "delivered_at",
          CANCELLED: "cancelled_at",
        };
        const tsCol = colMap[body.status];

        let newEtaSeconds = order.eta_seconds;
        let newEtaAt = order.eta_at;
        if (body.status === "DELIVERED") {
          newEtaSeconds = 0;
          newEtaAt = now;
        } else if (body.status === "PICKED_UP" && order.assigned_rider_id) {
          const riderGeo = geo.getRider(order.assigned_rider_id);
          if (riderGeo) {
            const distKm = haversineKm(riderGeo.lat, riderGeo.lng, order.dropoff_lat, order.dropoff_lng);
            newEtaSeconds = computeEtaSeconds(distKm, {
              speedMps: riderGeo.speedMps,
              surgeMultiplier: order.surge_multiplier,
            });
            newEtaAt = now + newEtaSeconds * 1000;
          }
        }

        if (tsCol) {
          db.prepare(
            `UPDATE orders SET status = ?, ${tsCol} = ?, eta_seconds = ?, eta_at = ?, updated_at = ? WHERE id = ?`,
          ).run(body.status, now, newEtaSeconds, newEtaAt, now, id);
        } else {
          db.prepare(
            "UPDATE orders SET status = ?, eta_seconds = ?, eta_at = ?, updated_at = ? WHERE id = ?",
          ).run(body.status, newEtaSeconds, newEtaAt, now, id);
        }

        db.prepare(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, payload_json, created_at)
           VALUES (?, 'STATUS_CHANGED', ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          order.status,
          body.status,
          auth.actorId,
          auth.role,
          body.reason ? JSON.stringify({ reason: body.reason }) : null,
          now,
        );

        const updated = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow;
        return { previous: order.status, order: updated, prevAssignedRider: order.assigned_rider_id };
      }).immediate();

      if (body.status === "READY") {
        // Queue async dispatch — NEVER inside the HTTP request!
        dispatch.enqueue(id, "order_ready");
      } else if (body.status === "CANCELLED") {
        dispatch.cancelPendingOffersForOrder(id);
        if (outcome.prevAssignedRider) {
          dispatch.releaseRiderSlot(outcome.prevAssignedRider);
        }
      } else if (body.status === "DELIVERED" && outcome.prevAssignedRider) {
        dispatch.releaseRiderSlot(outcome.prevAssignedRider);
      }

      bus.publish({
        type: "status",
        orderId: id,
        timestamp: new Date(now).toISOString(),
        data: {
          from_status: outcome.previous,
          status: outcome.order.status,
          assigned_rider_id: outcome.order.assigned_rider_id,
          eta_seconds: outcome.order.eta_seconds,
          eta_at: outcome.order.eta_at ? new Date(outcome.order.eta_at).toISOString() : null,
        },
      });

      return serializeOrder(db, outcome.order);
    },
  );

  // GET /api/orders/:id/track (Server-Sent Events)
  app.get(
    "/api/orders/:id/track",
    {
      preHandler: [sseAuth],
      schema: {
        tags: ["Realtime"],
        summary: "Subscribe to live order status, rider location, and ETA updates (SSE)",
        security: [{ bearerAuth: [] }],
        querystring: {
          type: "object",
          properties: {
            token: { type: "string", description: "Optional JWT token for EventSource clients" },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;
      if (!order) {
        throw new AppError(404, "ORDER_NOT_FOUND", `Order '${id}' not found`);
      }

      assertCanViewOrder(db, request.auth!, order);

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "*",
      });

      const writeEvent = (eventName: string, payload: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      const riderGeo = order.assigned_rider_id ? geo.getRider(order.assigned_rider_id) : undefined;
      writeEvent("snapshot", {
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        assigned_rider_id: order.assigned_rider_id,
        eta_seconds: order.eta_seconds,
        eta_at: order.eta_at ? new Date(order.eta_at).toISOString() : null,
        rider_location: riderGeo ? { lat: riderGeo.lat, lng: riderGeo.lng, heading: riderGeo.heading } : null,
      });

      const unsubscribe = bus.subscribe(id, (ev) => {
        writeEvent(ev.type, ev.data);
      });

      const heartbeat = setInterval(() => {
        writeEvent("ping", { ts: new Date().toISOString() });
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };

      request.raw.on("close", cleanup);
      request.raw.on("error", cleanup);
      res.on("close", cleanup);
    },
  );
}

function assertCanViewOrder(db: Db, auth: { sub: string; role: string; actorId: string }, order: OrderRow) {
  if (auth.role === "admin") return;
  if (auth.role === "customer" && order.customer_id === auth.sub) return;
  if (auth.role === "restaurant" && order.restaurant_id === auth.actorId) return;
  if (auth.role === "rider") {
    if (order.assigned_rider_id === auth.actorId) return;
    const offered = db
      .prepare("SELECT 1 FROM dispatch_offers WHERE order_id = ? AND rider_id = ?")
      .get(order.id, auth.actorId);
    if (offered) return;
  }
  throw new AppError(403, "FORBIDDEN", "You do not have permission to view this order");
}

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { makeAuthGuard } from "../auth.js";
import type { AppConfig } from "../config.js";
import { serializeOrder, type Db, type OrderRow, type RiderRow } from "../db.js";
import { AppError } from "../errors.js";
import type { TrackingEventBus } from "../events.js";
import { computeEtaSeconds, haversineKm, type GeoStore } from "../geo.js";
import type { DispatchQueue } from "../queue.js";
import type { SlidingWindowRateLimiter } from "../rate-limit.js";

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).nullable().optional(),
  speed: z.number().min(0).max(60).nullable().optional(),
  speed_mps: z.number().min(0).max(60).nullable().optional(),
});

export function registerRiderRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  geo: GeoStore,
  bus: TrackingEventBus,
  dispatch: DispatchQueue,
  limiter: SlidingWindowRateLimiter,
) {
  const riderOrAdmin = makeAuthGuard(config, { roles: ["rider", "admin"] });
  // Generous limit: 120 pings/min per rider (1 every 0.5s, 10x faster than 5s spec)
  const pingLimit = limiter.preHandler("rider_location", {
    max: 120,
    windowMs: 60_000,
    keyFn: (req) => (req.params as { id?: string }).id ?? req.ip,
  });

  // POST /api/riders/:id/location
  app.post(
    "/api/riders/:id/location",
    {
      preHandler: [riderOrAdmin, pingLimit],
      schema: {
        tags: ["Riders"],
        summary: "Ingest rider GPS ping (every 5s) and broadcast live ETA to tracked orders",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["lat", "lng"],
          properties: {
            lat: { type: "number", minimum: -90, maximum: 90 },
            lng: { type: "number", minimum: -180, maximum: 180 },
            heading: { type: "number", minimum: 0, maximum: 360 },
            speed: { type: "number", minimum: 0, maximum: 60 },
          },
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const auth = request.auth!;
      if (auth.role === "rider" && auth.actorId !== id) {
        throw new AppError(403, "FORBIDDEN", "Cannot update another rider's location");
      }

      const rider = db.prepare("SELECT id, status FROM riders WHERE id = ?").get(id) as
        | Pick<RiderRow, "id" | "status">
        | undefined;
      if (!rider) {
        throw new AppError(404, "RIDER_NOT_FOUND", `Rider '${id}' not found`);
      }

      const body = locationSchema.parse(request.body);
      const speedMps = body.speed_mps ?? body.speed ?? null;
      const now = Date.now();
      const entry = geo.updateLocation(id, body.lat, body.lng, {
        heading: body.heading ?? null,
        speedMps,
        timestamp: now,
      });

      // Broadcast location + updated ETA to all active orders assigned to this rider
      const activeOrders = db
        .prepare(
          `SELECT o.id, o.status, o.dropoff_lat, o.dropoff_lng, o.surge_multiplier, r.lat as rest_lat, r.lng as rest_lng
           FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
           WHERE o.assigned_rider_id = ? AND o.status IN ('READY', 'PICKED_UP')`,
        )
        .all(id) as Array<{
        id: string;
        status: string;
        dropoff_lat: number;
        dropoff_lng: number;
        surge_multiplier: number;
        rest_lat: number;
        rest_lng: number;
      }>;

      const updateEtaStmt = db.prepare("UPDATE orders SET eta_seconds = ?, eta_at = ?, updated_at = ? WHERE id = ?");
      const ts = new Date(now).toISOString();

      for (const order of activeOrders) {
        const remainingKm =
          order.status === "PICKED_UP"
            ? haversineKm(body.lat, body.lng, order.dropoff_lat, order.dropoff_lng)
            : haversineKm(body.lat, body.lng, order.rest_lat, order.rest_lng) +
              haversineKm(order.rest_lat, order.rest_lng, order.dropoff_lat, order.dropoff_lng);

        const etaSeconds = computeEtaSeconds(remainingKm, {
          speedMps,
          surgeMultiplier: order.surge_multiplier,
        });
        const etaAt = now + etaSeconds * 1000;
        updateEtaStmt.run(etaSeconds, etaAt, now, order.id);

        bus.publish({
          type: "location",
          orderId: order.id,
          timestamp: ts,
          data: {
            rider_id: id,
            lat: body.lat,
            lng: body.lng,
            heading: entry.heading,
            speed_mps: entry.speedMps,
            distance_remaining_km: Number(remainingKm.toFixed(3)),
            eta_seconds: etaSeconds,
            eta_at: new Date(etaAt).toISOString(),
          },
        });

        bus.publish({
          type: "eta",
          orderId: order.id,
          timestamp: ts,
          data: {
            eta_seconds: etaSeconds,
            eta_at: new Date(etaAt).toISOString(),
            distance_remaining_km: Number(remainingKm.toFixed(3)),
          },
        });
      }

      return {
        rider_id: id,
        status: "ONLINE",
        lat: entry.lat,
        lng: entry.lng,
        last_seen_at: ts,
        broadcast_orders: activeOrders.length,
      };
    },
  );

  // GET /api/riders/:id/offers
  app.get(
    "/api/riders/:id/offers",
    {
      preHandler: [riderOrAdmin],
      schema: {
        tags: ["Riders"],
        summary: "List active pending dispatch offers for a rider",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const auth = request.auth!;
      if (auth.role === "rider" && auth.actorId !== id) {
        throw new AppError(403, "FORBIDDEN", "Cannot view another rider's offers");
      }

      // Expire any stale offers before returning
      dispatch.sweepExpiredOffers();

      const now = Date.now();
      const rows = db
        .prepare(
          `SELECT o.id as offer_id, o.order_id, o.distance_km, o.is_batched, o.surge_multiplier,
                  o.estimated_payout, o.attempt_number, o.offered_at, o.expires_at,
                  ord.dropoff_lat, ord.dropoff_lng, ord.total as order_total,
                  r.id as restaurant_id, r.name as restaurant_name, r.lat as rest_lat, r.lng as rest_lng
           FROM dispatch_offers o
           JOIN orders ord ON ord.id = o.order_id
           JOIN restaurants r ON r.id = ord.restaurant_id
           WHERE o.rider_id = ? AND o.status = 'PENDING' AND o.expires_at > ?
           ORDER BY o.offered_at DESC`,
        )
        .all(id, now) as Array<{
        offer_id: string;
        order_id: string;
        distance_km: number;
        is_batched: number;
        surge_multiplier: number;
        estimated_payout: number;
        attempt_number: number;
        offered_at: number;
        expires_at: number;
        dropoff_lat: number;
        dropoff_lng: number;
        order_total: number;
        restaurant_id: string;
        restaurant_name: string;
        rest_lat: number;
        rest_lng: number;
      }>;

      return {
        offers: rows.map((row) => ({
          offer_id: row.offer_id,
          order_id: row.order_id,
          distance_km: row.distance_km,
          is_batched: Boolean(row.is_batched),
          surge_multiplier: row.surge_multiplier,
          estimated_payout: row.estimated_payout,
          attempt_number: row.attempt_number,
          offered_at: new Date(row.offered_at).toISOString(),
          expires_at: new Date(row.expires_at).toISOString(),
          order_total: Number(row.order_total.toFixed(2)),
          restaurant: {
            id: row.restaurant_id,
            name: row.restaurant_name,
            lat: row.rest_lat,
            lng: row.rest_lng,
          },
          dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
        })),
      };
    },
  );

  // POST /api/riders/:id/offers/:offerId/accept
  app.post(
    "/api/riders/:id/offers/:offerId/accept",
    {
      preHandler: [riderOrAdmin],
      schema: {
        tags: ["Riders"],
        summary: "Atomically accept a pending dispatch offer",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id, offerId } = request.params as { id: string; offerId: string };
      const auth = request.auth!;
      if (auth.role === "rider" && auth.actorId !== id) {
        throw new AppError(403, "FORBIDDEN", "Cannot accept another rider's offer");
      }

      const result = dispatch.acceptOffer(id, offerId);
      const freshOrder = db.prepare("SELECT * FROM orders WHERE id = ?").get(result.order.id) as OrderRow;
      return {
        offer_id: result.offer.id,
        order_id: result.order.id,
        status: "ACCEPTED",
        is_batched: result.isBatched,
        eta_seconds: result.etaSeconds,
        order: serializeOrder(db, freshOrder),
      };
    },
  );

  // POST /api/riders/:id/offers/:offerId/reject
  app.post(
    "/api/riders/:id/offers/:offerId/reject",
    {
      preHandler: [riderOrAdmin],
      schema: {
        tags: ["Riders"],
        summary: "Decline a pending dispatch offer and trigger immediate reassignment",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id, offerId } = request.params as { id: string; offerId: string };
      const auth = request.auth!;
      if (auth.role === "rider" && auth.actorId !== id) {
        throw new AppError(403, "FORBIDDEN", "Cannot reject another rider's offer");
      }

      const offer = dispatch.rejectOffer(id, offerId);
      return {
        offer_id: offer.id,
        order_id: offer.order_id,
        status: offer.status,
      };
    },
  );

  // GET /api/riders/:id
  app.get(
    "/api/riders/:id",
    {
      preHandler: [riderOrAdmin],
      schema: {
        tags: ["Riders"],
        summary: "Get rider status, capacity, and current coordinates",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const rider = db.prepare("SELECT * FROM riders WHERE id = ?").get(id) as RiderRow | undefined;
      if (!rider) {
        throw new AppError(404, "RIDER_NOT_FOUND", `Rider '${id}' not found`);
      }
      const live = geo.getRider(id);
      return {
        id: rider.id,
        name: rider.name,
        status: live ? (live.online ? "ONLINE" : "OFFLINE") : rider.status,
        capacity: rider.capacity,
        active_orders: rider.active_orders,
        lat: live?.lat ?? rider.lat,
        lng: live?.lng ?? rider.lng,
        last_seen_at: live?.lastSeenAt
          ? new Date(live.lastSeenAt).toISOString()
          : rider.last_seen_at
            ? new Date(rider.last_seen_at).toISOString()
            : null,
      };
    },
  );
}

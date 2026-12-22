import crypto from "node:crypto";
import type { AppConfig } from "./config.js";
import type { Db, OfferRow, OrderRow, RestaurantRow, RiderRow } from "./db.js";
import { AppError } from "./errors.js";
import type { TrackingEventBus } from "./events.js";
import { computeEtaSeconds, haversineKm, type GeoStore } from "./geo.js";

export interface DispatchJob {
  orderId: string;
  reason: string;
  enqueuedAt: number;
}

export interface SurgeSnapshot {
  multiplier: number;
  searchRadiusKm: number;
  pendingReadyOrders: number;
  availableRiders: number;
  demandSupplyRatio: number;
}

export class DispatchQueue {
  private readonly queue: DispatchJob[] = [];
  private readonly queuedOrderIds = new Set<string>();
  private readonly offerTimers = new Map<string, NodeJS.Timeout>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private processing = false;
  private processedJobs = 0;
  private offersCreated = 0;
  private offersExpired = 0;
  private offersRejected = 0;
  private offersAccepted = 0;
  private batchedAssignments = 0;
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
    private readonly geo: GeoStore,
    private readonly bus: TrackingEventBus,
  ) {}

  /** Never runs synchronously inside the HTTP handler — always deferred via setImmediate */
  enqueue(orderId: string, reason: string): void {
    if (this.closed) return;
    if (this.queuedOrderIds.has(orderId)) return;

    this.queuedOrderIds.add(orderId);
    this.queue.push({ orderId, reason, enqueuedAt: Date.now() });
    this.schedulePump();
  }

  private schedulePump(): void {
    if (this.processing || this.closed) return;
    this.processing = true;
    setImmediate(() => this.pump());
  }

  private pump(): void {
    try {
      while (this.queue.length > 0 && !this.closed) {
        const job = this.queue.shift()!;
        this.queuedOrderIds.delete(job.orderId);
        try {
          this.processOrder(job.orderId, job.reason);
          this.processedJobs++;
        } catch (err) {
          // Never crash the worker loop for one bad order
          console.error(`[dispatch] error processing order ${job.orderId}:`, err);
        }
      }
    } finally {
      this.processing = false;
      if (this.queue.length > 0 && !this.closed) {
        this.schedulePump();
      }
    }
  }

  computeSurge(lat: number, lng: number): SurgeSnapshot {
    const baseRadius = this.config.dispatchBaseRadiusKm;
    const readyOrders = this.db
      .prepare(
        "SELECT o.id, r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL",
      )
      .all() as Array<{ id: string; lat: number; lng: number }>;

    let pendingNearby = 0;
    for (const o of readyOrders) {
      if (haversineKm(lat, lng, o.lat, o.lng) <= baseRadius) pendingNearby++;
    }

    const nearbyRiders = this.geo.findNearby(lat, lng, baseRadius, 500);
    let availableRiders = 0;
    if (nearbyRiders.length > 0) {
      const ids = nearbyRiders.map((r) => r.riderId);
      const placeholders = ids.map(() => "?").join(",");
      const row = this.db
        .prepare(
          `SELECT COUNT(*) as cnt FROM riders WHERE id IN (${placeholders}) AND status = 'ONLINE' AND active_orders < capacity`,
        )
        .get(...ids) as { cnt: number };
      availableRiders = row.cnt;
    }

    const ratio = availableRiders === 0 ? (pendingNearby > 0 ? pendingNearby + 1 : 1) : pendingNearby / availableRiders;

    let multiplier = 1.0;
    if (ratio >= 3.0) multiplier = 1.8;
    else if (ratio >= 2.0) multiplier = 1.5;
    else if (ratio >= 1.5) multiplier = 1.2;

    const searchRadiusKm =
      multiplier > 1.0 ? this.config.dispatchSurgeRadiusKm : this.config.dispatchBaseRadiusKm;

    return {
      multiplier,
      searchRadiusKm,
      pendingReadyOrders: pendingNearby,
      availableRiders,
      demandSupplyRatio: Number(ratio.toFixed(2)),
    };
  }

  private scheduleRetry(orderId: string, delayMs = 2000): void {
    if (this.closed || this.retryTimers.has(orderId)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(orderId);
      this.enqueue(orderId, "retry_no_rider");
    }, delayMs);
    timer.unref();
    this.retryTimers.set(orderId, timer);
  }

  private scheduleOfferExpiry(offerId: string, orderId: string, timeoutMs: number): void {
    this.clearOfferTimer(offerId);
    const timer = setTimeout(() => {
      this.offerTimers.delete(offerId);
      this.expireOffer(offerId, orderId);
    }, timeoutMs);
    timer.unref();
    this.offerTimers.set(offerId, timer);
  }

  private clearOfferTimer(offerId: string): void {
    const existing = this.offerTimers.get(offerId);
    if (existing) {
      clearTimeout(existing);
      this.offerTimers.delete(offerId);
    }
  }

  /**
   * Selects the best available nearby rider (including batching eligibility)
   * and creates a PENDING dispatch offer with a 30s expiration timer.
   */
  private processOrder(orderId: string, reason: string): void {
    const now = Date.now();

    const order = this.db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow | undefined;
    if (!order || order.status !== "READY" || order.assigned_rider_id) {
      return;
    }

    // Check if there is already a live PENDING offer for this order
    const activePending = this.db
      .prepare("SELECT id, expires_at FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'")
      .get(orderId) as { id: string; expires_at: number } | undefined;

    if (activePending) {
      if (activePending.expires_at > now) {
        return; // still waiting for current rider's response
      }
      this.expireOffer(activePending.id, orderId);
    }

    const restaurant = this.db
      .prepare("SELECT * FROM restaurants WHERE id = ?")
      .get(order.restaurant_id) as RestaurantRow | undefined;
    if (!restaurant) return;

    const surge = this.computeSurge(restaurant.lat, restaurant.lng);
    const nearby = this.geo.findNearby(
      restaurant.lat,
      restaurant.lng,
      surge.searchRadiusKm,
      this.config.dispatchMaxCandidates * 3,
      now,
    );

    // Riders who already got an offer for this order (rejected/expired) are skipped first
    const priorOffers = this.db
      .prepare("SELECT rider_id, status FROM dispatch_offers WHERE order_id = ?")
      .all(orderId) as Array<{ rider_id: string; status: string }>;
    const excludedRiderIds = new Set(priorOffers.map((o) => o.rider_id));

    interface RankedCandidate {
      riderId: string;
      distanceKm: number;
      score: number;
      isBatched: boolean;
      speedMps: number | null;
    }

    const candidates: RankedCandidate[] = [];

    for (const candidate of nearby) {
      if (excludedRiderIds.has(candidate.riderId)) continue;

      const rider = this.db
        .prepare("SELECT * FROM riders WHERE id = ?")
        .get(candidate.riderId) as RiderRow | undefined;
      if (!rider || rider.status !== "ONLINE" || rider.active_orders >= rider.capacity) continue;

      // Avoid spamming a rider with multiple simultaneous pending offers for the same slot
      const riderPendingCount = (
        this.db
          .prepare("SELECT COUNT(*) as cnt FROM dispatch_offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?")
          .get(rider.id, now) as { cnt: number }
      ).cnt;
      if (rider.active_orders + riderPendingCount >= rider.capacity) continue;

      let isBatched = false;
      let score = candidate.distanceKm;

      if (rider.active_orders >= 1) {
        // Bonus: route-compatible batching check
        const activeOrder = this.db
          .prepare(
            `SELECT o.dropoff_lat, o.dropoff_lng, r.lat as rest_lat, r.lng as rest_lng
             FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
             WHERE o.assigned_rider_id = ? AND o.status IN ('READY', 'PICKED_UP')
             LIMIT 1`,
          )
          .get(rider.id) as
          | { dropoff_lat: number; dropoff_lng: number; rest_lat: number; rest_lng: number }
          | undefined;

        if (!activeOrder) continue;

        const pickupDetourKm = haversineKm(
          activeOrder.rest_lat,
          activeOrder.rest_lng,
          restaurant.lat,
          restaurant.lng,
        );
        const dropoffDetourKm = haversineKm(
          activeOrder.dropoff_lat,
          activeOrder.dropoff_lng,
          order.dropoff_lat,
          order.dropoff_lng,
        );

        if (
          pickupDetourKm > this.config.batchMaxPickupDetourKm ||
          dropoffDetourKm > this.config.batchMaxDropoffDetourKm
        ) {
          continue;
        }

        isBatched = true;
        // Slight penalty vs idle rider at exact same distance, but batched wins when closer on-route
        score = candidate.distanceKm + 0.35 * (pickupDetourKm + dropoffDetourKm);
      }

      candidates.push({
        riderId: rider.id,
        distanceKm: Number(candidate.distanceKm.toFixed(3)),
        score,
        isBatched,
        speedMps: candidate.speedMps,
      });
    }

    candidates.sort((a, b) => a.score - b.score);

    const best = candidates[0];
    if (!best) {
      // Update delay classification so ops/AI support sees why it's waiting
      this.db
        .prepare(
          "UPDATE orders SET delay_reason = ?, delay_detail = ?, updated_at = ? WHERE id = ? AND assigned_rider_id IS NULL",
        )
        .run(
          "NO_RIDER_AVAILABLE",
          `No eligible online rider within ${surge.searchRadiusKm} km (excluded ${excludedRiderIds.size} prior offers)`,
          now,
          orderId,
        );

      this.bus.publish({
        type: "offer",
        orderId,
        timestamp: new Date(now).toISOString(),
        data: { status: "searching", reason: "no_rider_available", surge_multiplier: surge.multiplier },
      });

      this.scheduleRetry(orderId, 2000);
      return;
    }

    const attemptNumber = priorOffers.length + 1;
    const offerId = `ofr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const expiresAt = now + this.config.offerTimeoutMs;
    const estimatedPayout = Number(((35 + best.distanceKm * 12) * surge.multiplier).toFixed(2));

    const createOfferTx = this.db.transaction(() => {
      const freshOrder = this.db
        .prepare("SELECT status, assigned_rider_id FROM orders WHERE id = ?")
        .get(orderId) as { status: string; assigned_rider_id: string | null } | undefined;
      if (!freshOrder || freshOrder.status !== "READY" || freshOrder.assigned_rider_id) {
        return false;
      }

      const existingPending = this.db
        .prepare("SELECT 1 FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'")
        .get(orderId);
      if (existingPending) return false;

      this.db
        .prepare(
          `INSERT INTO dispatch_offers
            (id, order_id, rider_id, status, distance_km, is_batched, surge_multiplier, estimated_payout, attempt_number, offered_at, expires_at)
           VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          offerId,
          orderId,
          best.riderId,
          best.distanceKm,
          best.isBatched ? 1 : 0,
          surge.multiplier,
          estimatedPayout,
          attemptNumber,
          now,
          expiresAt,
        );

      this.db
        .prepare(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, payload_json, created_at)
           VALUES (?, 'OFFER_SENT', 'READY', 'READY', 'dispatch-worker', 'system', ?, ?)`,
        )
        .run(
          orderId,
          JSON.stringify({
            offer_id: offerId,
            rider_id: best.riderId,
            distance_km: best.distanceKm,
            attempt: attemptNumber,
            is_batched: best.isBatched,
            surge_multiplier: surge.multiplier,
            reason,
          }),
          now,
        );

      return true;
    });

    const created = createOfferTx.immediate();
    if (!created) return;

    this.offersCreated++;
    this.scheduleOfferExpiry(offerId, orderId, this.config.offerTimeoutMs);

    this.bus.publish({
      type: "offer",
      orderId,
      timestamp: new Date(now).toISOString(),
      data: {
        offer_id: offerId,
        rider_id: best.riderId,
        status: "offered",
        distance_km: best.distanceKm,
        attempt: attemptNumber,
        is_batched: best.isBatched,
        surge_multiplier: surge.multiplier,
        expires_at: new Date(expiresAt).toISOString(),
      },
    });
  }

  /**
   * Race-safe atomic offer acceptance.
   * Uses SQLite BEGIN IMMEDIATE + conditional UPDATEs + partial unique index so:
   * - Never two riders for one order
   * - Never more than capacity for one rider
   * - Late accept after 30s timeout is rejected with OFFER_EXPIRED
   */
  acceptOffer(riderId: string, offerId: string): {
    offer: OfferRow;
    order: OrderRow;
    etaSeconds: number;
    isBatched: boolean;
  } {
    const now = Date.now();
    this.clearOfferTimer(offerId);

    type TxOutcome =
      | { ok: true; offer: OfferRow; order: OrderRow; etaSeconds: number; isBatched: boolean }
      | { ok: false; code: string; status: number; message: string; cascadeOrderId?: string };

    const tx = this.db.transaction((): TxOutcome => {
      const offer = this.db
        .prepare("SELECT * FROM dispatch_offers WHERE id = ?")
        .get(offerId) as OfferRow | undefined;

      if (!offer) {
        return { ok: false, status: 404, code: "OFFER_NOT_FOUND", message: "Dispatch offer not found" };
      }
      if (offer.rider_id !== riderId) {
        return { ok: false, status: 403, code: "FORBIDDEN", message: "This offer belongs to another rider" };
      }
      if (offer.status === "EXPIRED" || (offer.status === "PENDING" && now >= offer.expires_at)) {
        if (offer.status === "PENDING") {
          this.db
            .prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'")
            .run(now, offerId);
          this.db
            .prepare(
              `INSERT INTO order_events (order_id, type, actor_id, actor_role, payload_json, created_at)
               VALUES (?, 'OFFER_EXPIRED', ?, 'rider', ?, ?)`,
            )
            .run(offer.order_id, riderId, JSON.stringify({ offer_id: offerId, reason: "late_accept" }), now);
        }
        return {
          ok: false,
          status: 409,
          code: "OFFER_EXPIRED",
          message: "Offer has expired (30s timeout exceeded)",
          cascadeOrderId: offer.order_id,
        };
      }
      if (offer.status !== "PENDING") {
        return {
          ok: false,
          status: 409,
          code: "OFFER_NOT_PENDING",
          message: `Offer is already '${offer.status}'`,
        };
      }

      const order = this.db.prepare("SELECT * FROM orders WHERE id = ?").get(offer.order_id) as OrderRow | undefined;
      if (!order) {
        return { ok: false, status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" };
      }
      if (order.assigned_rider_id !== null || order.status !== "READY") {
        this.db
          .prepare("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?")
          .run(now, offerId);
        return {
          ok: false,
          status: 409,
          code: "ORDER_ALREADY_ASSIGNED",
          message: "Order is already assigned or no longer ready for dispatch",
        };
      }

      // Atomic capacity check & increment
      const riderUpdate = this.db
        .prepare(
          "UPDATE riders SET active_orders = active_orders + 1 WHERE id = ? AND status = 'ONLINE' AND active_orders < capacity",
        )
        .run(riderId);

      if (riderUpdate.changes !== 1) {
        const rider = this.db.prepare("SELECT status, active_orders, capacity FROM riders WHERE id = ?").get(riderId) as
          | { status: string; active_orders: number; capacity: number }
          | undefined;
        if (!rider || rider.status !== "ONLINE") {
          return {
            ok: false,
            status: 409,
            code: "RIDER_OFFLINE",
            message: "Rider must be ONLINE with recent location ping to accept offers",
          };
        }
        return {
          ok: false,
          status: 409,
          code: "RIDER_AT_CAPACITY",
          message: `Rider is already at maximum capacity (${rider.active_orders}/${rider.capacity})`,
        };
      }

      const restaurant = this.db
        .prepare("SELECT lat, lng FROM restaurants WHERE id = ?")
        .get(order.restaurant_id) as { lat: number; lng: number };
      const riderGeo = this.geo.getRider(riderId);
      const riderToRestKm = riderGeo
        ? haversineKm(riderGeo.lat, riderGeo.lng, restaurant.lat, restaurant.lng)
        : offer.distance_km;
      const restToDropoffKm = haversineKm(restaurant.lat, restaurant.lng, order.dropoff_lat, order.dropoff_lng);
      const etaSeconds = computeEtaSeconds(riderToRestKm + restToDropoffKm, {
        speedMps: riderGeo?.speedMps,
        surgeMultiplier: offer.surge_multiplier,
      });
      const etaAt = now + etaSeconds * 1000;

      // Atomic single-assignment guard on order row
      const orderUpdate = this.db
        .prepare(
          `UPDATE orders
           SET assigned_rider_id = ?, is_batched = ?, surge_multiplier = ?, eta_seconds = ?, eta_at = ?, delay_reason = NULL, delay_detail = NULL, updated_at = ?
           WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`,
        )
        .run(riderId, offer.is_batched, offer.surge_multiplier, etaSeconds, etaAt, now, order.id);

      if (orderUpdate.changes !== 1) {
        // Roll back whole transaction by throwing
        throw new AppError(409, "ORDER_ALREADY_ASSIGNED", "Order was concurrently assigned to another rider");
      }

      // Mark this offer accepted and cancel any other pending offers for this order
      this.db
        .prepare("UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ?")
        .run(now, offerId);
      this.db
        .prepare(
          "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND id != ? AND status = 'PENDING'",
        )
        .run(now, order.id, offerId);

      this.db
        .prepare(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, payload_json, created_at)
           VALUES (?, 'RIDER_ASSIGNED', 'READY', 'READY', ?, 'rider', ?, ?)`,
        )
        .run(
          order.id,
          riderId,
          JSON.stringify({
            offer_id: offerId,
            rider_id: riderId,
            eta_seconds: etaSeconds,
            is_batched: Boolean(offer.is_batched),
          }),
          now,
        );

      const updatedOffer = this.db.prepare("SELECT * FROM dispatch_offers WHERE id = ?").get(offerId) as OfferRow;
      const updatedOrder = this.db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id) as OrderRow;

      return {
        ok: true,
        offer: updatedOffer,
        order: updatedOrder,
        etaSeconds,
        isBatched: Boolean(offer.is_batched),
      };
    });

    const result = tx.immediate();
    if (!result.ok) {
      if (result.cascadeOrderId) {
        this.offersExpired++;
        this.enqueue(result.cascadeOrderId, "late_accept_cascade");
      }
      throw new AppError(result.status, result.code, result.message);
    }

    this.offersAccepted++;
    if (result.isBatched) this.batchedAssignments++;

    const ts = new Date(now).toISOString();
    this.bus.publish({
      type: "status",
      orderId: result.order.id,
      timestamp: ts,
      data: {
        status: result.order.status,
        assigned_rider_id: riderId,
        is_batched: result.isBatched,
        eta_seconds: result.etaSeconds,
        eta_at: new Date(now + result.etaSeconds * 1000).toISOString(),
      },
    });

    return result;
  }

  rejectOffer(riderId: string, offerId: string): OfferRow {
    const now = Date.now();
    this.clearOfferTimer(offerId);

    const tx = this.db.transaction(() => {
      const offer = this.db
        .prepare("SELECT * FROM dispatch_offers WHERE id = ?")
        .get(offerId) as OfferRow | undefined;

      if (!offer) {
        throw new AppError(404, "OFFER_NOT_FOUND", "Dispatch offer not found");
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, "FORBIDDEN", "This offer belongs to another rider");
      }
      if (offer.status !== "PENDING") {
        throw new AppError(409, "OFFER_NOT_PENDING", `Offer is already '${offer.status}'`);
      }

      this.db
        .prepare("UPDATE dispatch_offers SET status = 'REJECTED', responded_at = ? WHERE id = ?")
        .run(now, offerId);

      this.db
        .prepare(
          `INSERT INTO order_events (order_id, type, actor_id, actor_role, payload_json, created_at)
           VALUES (?, 'OFFER_REJECTED', ?, 'rider', ?, ?)`,
        )
        .run(offer.order_id, riderId, JSON.stringify({ offer_id: offerId }), now);

      return this.db.prepare("SELECT * FROM dispatch_offers WHERE id = ?").get(offerId) as OfferRow;
    });

    const updated = tx.immediate();
    this.offersRejected++;
    this.enqueue(updated.order_id, "rider_rejected");
    return updated;
  }

  expireOffer(offerId: string, orderId?: string): boolean {
    const now = Date.now();
    this.clearOfferTimer(offerId);

    const expiredOrderId = this.db.transaction(() => {
      const offer = this.db
        .prepare("SELECT id, order_id, rider_id, status FROM dispatch_offers WHERE id = ?")
        .get(offerId) as { id: string; order_id: string; rider_id: string; status: string } | undefined;

      if (!offer || offer.status !== "PENDING") return null;

      this.db
        .prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'")
        .run(now, offerId);

      this.db
        .prepare(
          `INSERT INTO order_events (order_id, type, actor_id, actor_role, payload_json, created_at)
           VALUES (?, 'OFFER_EXPIRED', 'dispatch-worker', 'system', ?, ?)`,
        )
        .run(
          offer.order_id,
          JSON.stringify({ offer_id: offerId, rider_id: offer.rider_id, reason: "timeout" }),
          now,
        );

      return offer.order_id;
    }).immediate();

    if (expiredOrderId) {
      this.offersExpired++;
      this.enqueue(orderId ?? expiredOrderId, "offer_timeout");
      return true;
    }
    return false;
  }

  /** Called when a rider goes offline due to 60s silence — expire any pending offers immediately */
  handleRiderOffline(riderId: string): number {
    const pendingOffers = this.db
      .prepare("SELECT id, order_id FROM dispatch_offers WHERE rider_id = ? AND status = 'PENDING'")
      .all(riderId) as Array<{ id: string; order_id: string }>;

    let expired = 0;
    for (const o of pendingOffers) {
      if (this.expireOffer(o.id, o.order_id)) expired++;
    }
    return expired;
  }

  /** Background safety net for any expired offers whose timers were delayed or lost across restart */
  sweepExpiredOffers(now = Date.now()): number {
    const rows = this.db
      .prepare("SELECT id, order_id FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= ?")
      .all(now) as Array<{ id: string; order_id: string }>;

    let count = 0;
    for (const r of rows) {
      if (this.expireOffer(r.id, r.order_id)) count++;
    }
    return count;
  }

  /** Release rider capacity when an assigned order is delivered or cancelled */
  releaseRiderSlot(riderId: string): void {
    this.db
      .prepare("UPDATE riders SET active_orders = MAX(0, active_orders - 1) WHERE id = ?")
      .run(riderId);
  }

  cancelPendingOffersForOrder(orderId: string): void {
    const now = Date.now();
    const pending = this.db
      .prepare("SELECT id FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'")
      .all(orderId) as Array<{ id: string }>;
    for (const p of pending) this.clearOfferTimer(p.id);

    this.db
      .prepare("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'")
      .run(now, orderId);
  }

  stats() {
    return {
      queueDepth: this.queue.length,
      activeOfferTimers: this.offerTimers.size,
      activeRetryTimers: this.retryTimers.size,
      processedJobs: this.processedJobs,
      offersCreated: this.offersCreated,
      offersAccepted: this.offersAccepted,
      offersRejected: this.offersRejected,
      offersExpired: this.offersExpired,
      batchedAssignments: this.batchedAssignments,
    };
  }

  shutdown(): void {
    this.closed = true;
    for (const t of this.offerTimers.values()) clearTimeout(t);
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.offerTimers.clear();
    this.retryTimers.clear();
  }
}

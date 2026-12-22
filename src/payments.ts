import crypto from "node:crypto";
import type { AppConfig } from "./config.js";
import type { Db, OrderRow } from "./db.js";
import { AppError } from "./errors.js";
import type { TrackingEventBus } from "./events.js";

export interface ParsedSignature {
  timestampSec: number;
  v1: string;
}

/**
 * Parses `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
 */
export function parseWebhookSignature(headerValue: string | undefined): ParsedSignature {
  if (!headerValue) {
    throw new AppError(401, "INVALID_SIGNATURE", "Missing X-Signature header");
  }

  const parts = headerValue.split(",").map((p) => p.trim());
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t") tStr = val;
    if (key === "v1") v1 = val;
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Malformed X-Signature header");
  }

  return { timestampSec: Number(tStr), v1: v1.toLowerCase() };
}

export function computeWebhookSignature(secret: string, timestampSec: number, rawBody: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`, "utf8")
    .digest("hex");
}

export function verifyWebhookSignature(
  config: AppConfig,
  headerValue: string | undefined,
  rawBody: string,
  nowMs = Date.now(),
): number {
  const { timestampSec, v1 } = parseWebhookSignature(headerValue);

  // Replay protection: reject timestamps outside allowed clock skew
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - timestampSec) > config.paymentWebhookMaxSkewSec) {
    throw new AppError(
      401,
      "SIGNATURE_EXPIRED",
      `Webhook timestamp skew exceeds ${config.paymentWebhookMaxSkewSec}s`,
    );
  }

  const expectedHex = computeWebhookSignature(config.paymentWebhookSecret, timestampSec, rawBody);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = Buffer.from(v1, "hex");

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature verification failed");
  }

  return timestampSec;
}

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export function processPaymentWebhook(
  db: Db,
  bus: TrackingEventBus,
  payload: PaymentWebhookPayload,
  now = Date.now(),
): { received: true; duplicate: boolean; orderId: string; orderStatus: string; paymentStatus: string } {
  const tx = db.transaction(() => {
    // 1. Idempotency check on provider event ID
    const existing = db
      .prepare("SELECT event_id, order_id FROM webhook_events WHERE event_id = ?")
      .get(payload.id) as { event_id: string; order_id: string | null } | undefined;

    if (existing) {
      const order = existing.order_id
        ? (db.prepare("SELECT id, status, payment_status FROM orders WHERE id = ?").get(existing.order_id) as
            | Pick<OrderRow, "id" | "status" | "payment_status">
            | undefined)
        : undefined;
      return {
        received: true as const,
        duplicate: true,
        orderId: payload.data.order_id,
        orderStatus: order?.status ?? "UNKNOWN",
        paymentStatus: order?.payment_status ?? "UNKNOWN",
      };
    }

    const order = db
      .prepare("SELECT * FROM orders WHERE id = ?")
      .get(payload.data.order_id) as OrderRow | undefined;

    if (!order) {
      throw new AppError(404, "ORDER_NOT_FOUND", `Order '${payload.data.order_id}' not found`);
    }

    // Record webhook event atomically so concurrent duplicates are caught by PRIMARY KEY
    db.prepare(
      "INSERT INTO webhook_events (event_id, event_type, order_id, payload_json, processed_at) VALUES (?, ?, ?, ?, ?)",
    ).run(payload.id, payload.type, order.id, JSON.stringify(payload), now);

    if (payload.type === "payment.succeeded") {
      // Tolerate minor floating-point rounding differences (<= 0.01)
      if (Math.abs(Number(payload.data.amount) - Number(order.total)) > 0.01) {
        throw new AppError(400, "AMOUNT_MISMATCH", "Webhook payment amount does not match order total", {
          expected: Number(order.total.toFixed(2)),
          received: Number(payload.data.amount),
        });
      }

      if (order.status === "PLACED") {
        // Payment succeeds -> mark paid AND transition PLACED -> ACCEPTED atomically
        db.prepare(
          `UPDATE orders
           SET payment_status = 'SUCCEEDED', status = 'ACCEPTED', accepted_at = ?, updated_at = ?
           WHERE id = ?`,
        ).run(now, now, order.id);

        db.prepare(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, payload_json, created_at)
           VALUES (?, 'PAYMENT_SUCCEEDED', 'PLACED', 'ACCEPTED', 'payment-webhook', 'system', ?, ?)`,
        ).run(
          order.id,
          JSON.stringify({ event_id: payload.id, amount: payload.data.amount }),
          now,
        );
      } else if (order.payment_status !== "SUCCEEDED") {
        db.prepare("UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = ? WHERE id = ?").run(
          now,
          order.id,
        );
        db.prepare(
          `INSERT INTO order_events (order_id, type, actor_id, actor_role, payload_json, created_at)
           VALUES (?, 'PAYMENT_SUCCEEDED', 'payment-webhook', 'system', ?, ?)`,
        ).run(
          order.id,
          JSON.stringify({ event_id: payload.id, amount: payload.data.amount, note: `Order already ${order.status}` }),
          now,
        );
      }
    } else if (payload.type === "payment.failed") {
      db.prepare("UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?").run(now, order.id);
      db.prepare(
        `INSERT INTO order_events (order_id, type, actor_id, actor_role, payload_json, created_at)
         VALUES (?, 'PAYMENT_FAILED', 'payment-webhook', 'system', ?, ?)`,
      ).run(order.id, JSON.stringify({ event_id: payload.id }), now);
    }

    const updated = db
      .prepare("SELECT id, status, payment_status FROM orders WHERE id = ?")
      .get(order.id) as Pick<OrderRow, "id" | "status" | "payment_status">;

    return {
      received: true as const,
      duplicate: false,
      orderId: updated.id,
      orderStatus: updated.status,
      paymentStatus: updated.payment_status,
    };
  });

  const result = tx.immediate();

  if (!result.duplicate) {
    bus.publish({
      type: "status",
      orderId: result.orderId,
      timestamp: new Date(now).toISOString(),
      data: {
        status: result.orderStatus,
        payment_status: result.paymentStatus,
        event_type: payload.type,
      },
    });
  }

  return result;
}

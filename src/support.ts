import type { AppConfig } from "./config.js";
import type { Db, OrderRow, RestaurantRow } from "./db.js";
import { computeEtaSeconds, haversineKm, type GeoStore } from "./geo.js";

export type DelayCategory =
  | "ON_TIME"
  | "PAYMENT_PENDING"
  | "RESTAURANT_PREP_DELAY"
  | "NO_RIDER_AVAILABLE"
  | "RIDER_OFFER_TIMEOUT"
  | "RIDER_EN_ROUTE_DELAY"
  | "HIGH_SURGE_DEMAND"
  | "CANCELLED"
  | "UNKNOWN";

export interface DelayClassification {
  category: DelayCategory;
  severity: "none" | "low" | "medium" | "high";
  reason: string;
  evidence: Record<string, unknown>;
}

/**
 * Real database-backed tools exposed to Gemini function calling (and fallback engine).
 * Every factual claim in /api/support/ask comes exclusively from these tool outputs.
 */
export function toolGetOrderStatus(db: Db, orderId: string) {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow | undefined;
  if (!order) return { found: false as const, order_id: orderId };

  const restaurant = db
    .prepare("SELECT id, name, lat, lng, avg_prep_sec FROM restaurants WHERE id = ?")
    .get(order.restaurant_id) as Pick<RestaurantRow, "id" | "name" | "lat" | "lng" | "avg_prep_sec">;

  return {
    found: true as const,
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: Number(order.total.toFixed(2)),
    restaurant_name: restaurant?.name ?? "Unknown",
    assigned_rider_id: order.assigned_rider_id,
    is_batched: Boolean(order.is_batched),
    surge_multiplier: Number(order.surge_multiplier.toFixed(2)),
    placed_at: new Date(order.placed_at).toISOString(),
    accepted_at: order.accepted_at ? new Date(order.accepted_at).toISOString() : null,
    ready_at: order.ready_at ? new Date(order.ready_at).toISOString() : null,
    picked_up_at: order.picked_up_at ? new Date(order.picked_up_at).toISOString() : null,
    delivered_at: order.delivered_at ? new Date(order.delivered_at).toISOString() : null,
    cancelled_at: order.cancelled_at ? new Date(order.cancelled_at).toISOString() : null,
    promised_at: order.promised_at ? new Date(order.promised_at).toISOString() : null,
  };
}

export function toolGetOrderTimeline(db: Db, orderId: string) {
  const events = db
    .prepare(
      "SELECT type, from_status, to_status, actor_role, payload_json, created_at FROM order_events WHERE order_id = ? ORDER BY created_at ASC",
    )
    .all(orderId) as Array<{
    type: string;
    from_status: string | null;
    to_status: string | null;
    actor_role: string | null;
    payload_json: string | null;
    created_at: number;
  }>;

  const offers = db
    .prepare(
      "SELECT id, rider_id, status, attempt_number, distance_km, offered_at, expires_at, responded_at FROM dispatch_offers WHERE order_id = ? ORDER BY attempt_number ASC",
    )
    .all(orderId) as Array<{
    id: string;
    rider_id: string;
    status: string;
    attempt_number: number;
    distance_km: number;
    offered_at: number;
    expires_at: number;
    responded_at: number | null;
  }>;

  return {
    order_id: orderId,
    events: events.map((e) => ({
      type: e.type,
      from_status: e.from_status,
      to_status: e.to_status,
      actor_role: e.actor_role,
      payload: e.payload_json ? JSON.parse(e.payload_json) : null,
      at: new Date(e.created_at).toISOString(),
    })),
    offer_attempts: offers.length,
    expired_offers: offers.filter((o) => o.status === "EXPIRED").length,
    rejected_offers: offers.filter((o) => o.status === "REJECTED").length,
    pending_offer: offers.find((o) => o.status === "PENDING") ?? null,
  };
}

export function toolGetEtaAndLocation(db: Db, geo: GeoStore, orderId: string) {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow | undefined;
  if (!order) return { found: false as const, order_id: orderId };

  const restaurant = db
    .prepare("SELECT lat, lng, avg_prep_sec FROM restaurants WHERE id = ?")
    .get(order.restaurant_id) as { lat: number; lng: number; avg_prep_sec: number };

  if (!order.assigned_rider_id) {
    return {
      found: true as const,
      order_id: orderId,
      rider_assigned: false,
      rider_location: null,
      eta_seconds: order.eta_seconds,
      eta_at: order.eta_at ? new Date(order.eta_at).toISOString() : null,
    };
  }

  const riderGeo = geo.getRider(order.assigned_rider_id);
  const distanceToTargetKm = riderGeo
    ? order.status === "PICKED_UP"
      ? haversineKm(riderGeo.lat, riderGeo.lng, order.dropoff_lat, order.dropoff_lng)
      : haversineKm(riderGeo.lat, riderGeo.lng, restaurant.lat, restaurant.lng) +
        haversineKm(restaurant.lat, restaurant.lng, order.dropoff_lat, order.dropoff_lng)
    : null;

  const etaSeconds =
    order.status === "DELIVERED"
      ? 0
      : distanceToTargetKm !== null
        ? computeEtaSeconds(distanceToTargetKm, {
            speedMps: riderGeo?.speedMps,
            surgeMultiplier: order.surge_multiplier,
          })
        : order.eta_seconds;

  return {
    found: true as const,
    order_id: orderId,
    rider_assigned: true,
    rider_id: order.assigned_rider_id,
    rider_online: riderGeo?.online ?? false,
    rider_location: riderGeo ? { lat: riderGeo.lat, lng: riderGeo.lng } : null,
    distance_remaining_km: distanceToTargetKm !== null ? Number(distanceToTargetKm.toFixed(2)) : null,
    eta_seconds: etaSeconds,
    eta_at: etaSeconds !== null ? new Date(Date.now() + etaSeconds * 1000).toISOString() : null,
  };
}

export function toolClassifyDelayReason(db: Db, geo: GeoStore, orderId: string, now = Date.now()): DelayClassification {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow | undefined;
  if (!order) {
    return { category: "UNKNOWN", severity: "none", reason: "Order not found", evidence: { order_id: orderId } };
  }

  if (order.status === "CANCELLED") {
    return {
      category: "CANCELLED",
      severity: "none",
      reason: "Order has been cancelled",
      evidence: { status: order.status, cancelled_at: order.cancelled_at },
    };
  }

  if (order.status === "DELIVERED") {
    const promised = order.promised_at ?? order.placed_at + 40 * 60_000;
    const lateSec = Math.round(((order.delivered_at ?? now) - promised) / 1000);
    if (lateSec > 300) {
      return {
        category: order.delay_reason === "NO_RIDER_AVAILABLE" ? "NO_RIDER_AVAILABLE" : "RIDER_EN_ROUTE_DELAY",
        severity: "low",
        reason: `Order was delivered ${Math.round(lateSec / 60)} min after promised time`,
        evidence: { late_seconds: lateSec },
      };
    }
    return {
      category: "ON_TIME",
      severity: "none",
      reason: "Order was delivered on time",
      evidence: { status: order.status },
    };
  }

  if (order.status === "PLACED" && order.payment_status !== "SUCCEEDED") {
    return {
      category: "PAYMENT_PENDING",
      severity: now - order.placed_at > 5 * 60_000 ? "medium" : "low",
      reason: `Waiting for payment confirmation (payment_status=${order.payment_status})`,
      evidence: { payment_status: order.payment_status, waiting_sec: Math.round((now - order.placed_at) / 1000) },
    };
  }

  if (order.status === "ACCEPTED") {
    const restaurant = db
      .prepare("SELECT avg_prep_sec FROM restaurants WHERE id = ?")
      .get(order.restaurant_id) as { avg_prep_sec: number } | undefined;
    const avgPrepSec = restaurant?.avg_prep_sec ?? 600;
    const prepElapsedSec = Math.round((now - (order.accepted_at ?? order.placed_at)) / 1000);
    if (prepElapsedSec > avgPrepSec) {
      return {
        category: "RESTAURANT_PREP_DELAY",
        severity: prepElapsedSec > avgPrepSec * 1.5 ? "high" : "medium",
        reason: `Kitchen preparation is taking ${Math.round(prepElapsedSec / 60)} min (avg ${Math.round(avgPrepSec / 60)} min)`,
        evidence: { prep_elapsed_sec: prepElapsedSec, avg_prep_sec: avgPrepSec },
      };
    }
    return {
      category: "ON_TIME",
      severity: "none",
      reason: "Restaurant is preparing your order within normal time",
      evidence: { prep_elapsed_sec: prepElapsedSec, avg_prep_sec: avgPrepSec },
    };
  }

  if (order.status === "READY" && !order.assigned_rider_id) {
    const offers = db
      .prepare("SELECT status FROM dispatch_offers WHERE order_id = ?")
      .all(orderId) as Array<{ status: string }>;
    const expiredCount = offers.filter((o) => o.status === "EXPIRED").length;
    const rejectedCount = offers.filter((o) => o.status === "REJECTED").length;
    const waitSec = Math.round((now - (order.ready_at ?? order.updated_at)) / 1000);

    if (order.surge_multiplier >= 1.5) {
      return {
        category: "HIGH_SURGE_DEMAND",
        severity: "high",
        reason: `High demand surge (${order.surge_multiplier}x) is slowing rider matching`,
        evidence: { surge_multiplier: order.surge_multiplier, wait_sec: waitSec, expired_offers: expiredCount },
      };
    }
    if (expiredCount > 0 || rejectedCount > 0) {
      return {
        category: "RIDER_OFFER_TIMEOUT",
        severity: expiredCount >= 2 ? "high" : "medium",
        reason: `Waiting for rider acceptance (${expiredCount} expired, ${rejectedCount} declined offers)`,
        evidence: { expired_offers: expiredCount, rejected_offers: rejectedCount, wait_sec: waitSec },
      };
    }
    return {
      category: "NO_RIDER_AVAILABLE",
      severity: waitSec > 120 ? "high" : "medium",
      reason: order.delay_detail ?? `Food is ready; searching for nearest available rider (${waitSec}s elapsed)`,
      evidence: { wait_sec: waitSec, offer_attempts: offers.length },
    };
  }

  // Assigned rider (READY or PICKED_UP)
  if (order.assigned_rider_id) {
    const riderGeo = geo.getRider(order.assigned_rider_id);
    const silentSec = riderGeo ? Math.round((now - riderGeo.lastSeenAt) / 1000) : null;
    if (riderGeo && !riderGeo.online) {
      return {
        category: "RIDER_EN_ROUTE_DELAY",
        severity: "high",
        reason: `Assigned rider's GPS has been silent for ${silentSec}s`,
        evidence: { rider_id: order.assigned_rider_id, silent_sec: silentSec },
      };
    }
    if (order.promised_at && order.eta_at && order.eta_at > order.promised_at + 5 * 60_000) {
      return {
        category: "RIDER_EN_ROUTE_DELAY",
        severity: "medium",
        reason: "Current ETA is behind the original promised time due to travel conditions",
        evidence: { eta_seconds: order.eta_seconds, promised_at: new Date(order.promised_at).toISOString() },
      };
    }
    return {
      category: "ON_TIME",
      severity: "none",
      reason:
        order.status === "PICKED_UP"
          ? "Rider has picked up the order and is on the way"
          : "Rider is assigned and heading to the restaurant",
      evidence: { rider_id: order.assigned_rider_id, eta_seconds: order.eta_seconds },
    };
  }

  return { category: "ON_TIME", severity: "none", reason: "Order is progressing normally", evidence: {} };
}

function buildDeterministicAnswer(
  question: string,
  statusTool: ReturnType<typeof toolGetOrderStatus>,
  etaTool: ReturnType<typeof toolGetEtaAndLocation>,
  timelineTool: ReturnType<typeof toolGetOrderTimeline>,
  delay: DelayClassification,
): string {
  if (!statusTool.found) {
    return `I could not find order ${statusTool.order_id} in the system. Please double-check the order ID.`;
  }

  const lines: string[] = [];
  const q = question.toLowerCase();

  lines.push(
    `Order ${statusTool.order_id} from ${statusTool.restaurant_name} is currently ${statusTool.status} (payment: ${statusTool.payment_status}, total: ${statusTool.total}).`,
  );

  if (etaTool.found && etaTool.rider_assigned) {
    const etaMin = etaTool.eta_seconds !== null ? Math.max(1, Math.round(etaTool.eta_seconds / 60)) : null;
    lines.push(
      `Rider ${etaTool.rider_id} is assigned (${etaTool.rider_online ? "online" : "offline/stale"})` +
        (etaTool.distance_remaining_km !== null ? `, ${etaTool.distance_remaining_km} km remaining` : "") +
        (etaMin !== null ? `, ETA ~${etaMin} min` : "") +
        ".",
    );
  } else if (statusTool.status === "READY") {
    lines.push(
      `No rider is assigned yet (${timelineTool.offer_attempts} dispatch attempt(s), ${timelineTool.expired_offers} expired, ${timelineTool.rejected_offers} declined).`,
    );
  }

  if (q.includes("late") || q.includes("why") || q.includes("delay") || delay.category !== "ON_TIME") {
    lines.push(`Delay assessment [${delay.category}]: ${delay.reason}.`);
  }

  return lines.join(" ");
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        functionCall?: { name: string; args?: Record<string, unknown> };
      }>;
    };
  }>;
}

export interface SupportAskResult {
  answer: string;
  order_id: string;
  order_status: string | null;
  delay_classification: DelayClassification;
  tools_used: Array<{ name: string; result: unknown }>;
  grounded: true;
  provider: "gemini" | "deterministic-tools";
}

/**
 * Answers customer/ops questions strictly from live tool outputs.
 * Uses Gemini tool-calling when GEMINI_API_KEY is configured, otherwise falls back
 * to the deterministic grounded responder using the exact same DB tools.
 */
export async function answerSupportQuestion(
  config: AppConfig,
  db: Db,
  geo: GeoStore,
  orderId: string,
  question: string,
): Promise<SupportAskResult> {
  // Always execute core tools so every answer is grounded and delay classification is stored for ops.
  const statusData = toolGetOrderStatus(db, orderId);
  const timelineData = toolGetOrderTimeline(db, orderId);
  const etaData = toolGetEtaAndLocation(db, geo, orderId);
  const delay = toolClassifyDelayReason(db, geo, orderId);

  if (statusData.found) {
    db.prepare("UPDATE orders SET delay_reason = ?, delay_detail = ?, updated_at = ? WHERE id = ?").run(
      delay.category === "ON_TIME" ? null : delay.category,
      delay.category === "ON_TIME" ? null : delay.reason,
      Date.now(),
      orderId,
    );
  }

  const toolsUsed = [
    { name: "get_order_status", result: statusData },
    { name: "get_order_timeline", result: timelineData },
    { name: "get_eta_and_location", result: etaData },
    { name: "classify_delay_reason", result: delay },
  ];

  if (config.geminiApiKey) {
    try {
      const answer = await callGeminiGrounded(config, orderId, question, toolsUsed);
      if (answer) {
        return {
          answer,
          order_id: orderId,
          order_status: statusData.found ? statusData.status : null,
          delay_classification: delay,
          tools_used: toolsUsed,
          grounded: true,
          provider: "gemini",
        };
      }
    } catch {
      // Gracefully fall back to deterministic grounded answer on API/network error
    }
  }

  return {
    answer: buildDeterministicAnswer(question, statusData, etaData, timelineData, delay),
    order_id: orderId,
    order_status: statusData.found ? statusData.status : null,
    delay_classification: delay,
    tools_used: toolsUsed,
    grounded: true,
    provider: "deterministic-tools",
  };
}

async function callGeminiGrounded(
  config: AppConfig,
  orderId: string,
  question: string,
  toolsUsed: Array<{ name: string; result: unknown }>,
): Promise<string | null> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

  const systemInstruction = [
    "You are Tomato Live's order support assistant.",
    "STRICT RULE: Only state facts explicitly present in the provided tool results.",
    "NEVER invent or guess an order status, ETA, rider name, or delay cause.",
    "Cite the exact order status and delay category concisely in 2-4 sentences.",
  ].join(" ");

  const prompt = [
    `Order ID: ${orderId}`,
    `Customer question: ${question}`,
    "Tool outputs (authoritative live DB state):",
    JSON.stringify(toolsUsed, null, 2),
  ].join("\n\n");

  const resp = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 250 },
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!resp.ok) return null;
  const json = (await resp.json()) as GeminiResponse;
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  return text || null;
}

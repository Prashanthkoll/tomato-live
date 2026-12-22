import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type TomatoAppContext } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { computeWebhookSignature } from "../src/payments.js";

function makeTestConfig(overrides?: Partial<AppConfig>): AppConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    nodeEnv: "test",
    dbPath: ":memory:",
    jwtSecret: "test-jwt-secret-key",
    jwtExpiresIn: "1d",
    paymentWebhookSecret: "whsec_aiopen_r2_test",
    paymentWebhookMaxSkewSec: 300,
    enableEvalHooks: true,
    riderOfflineAfterMs: 60_000,
    offerTimeoutMs: 500, // fast timeout for deterministic unit/integration testing
    dispatchBaseRadiusKm: 5,
    dispatchSurgeRadiusKm: 10,
    dispatchMaxCandidates: 25,
    batchMaxPickupDetourKm: 2.5,
    batchMaxDropoffDetourKm: 3.5,
    geminiApiKey: "",
    geminiModel: "gemini-2.5-flash",
    rateLimitEnabled: true,
    ...overrides,
  };
}

function signWebhook(secret: string, bodyObj: unknown, timestampSec = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(bodyObj);
  const sig = computeWebhookSignature(secret, timestampSec, raw);
  return { raw, header: `t=${timestampSec},v1=${sig}` };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 2000, intervalMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Tomato Live — full integration suite", () => {
  let ctx: TomatoAppContext;
  let baseUrl: string;

  beforeAll(async () => {
    ctx = await buildApp(makeTestConfig());
    ctx.startBackgroundTasks();
    baseUrl = await ctx.app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await ctx.closeAll();
  });

  async function seedActors(opts: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    lat?: number;
    lng?: number;
    capacity?: number;
  }) {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: {
        riders: opts.riders ?? 2,
        restaurants: opts.restaurants ?? 1,
        customers: opts.customers ?? 1,
        near: { lat: opts.lat ?? 12.9716, lng: opts.lng ?? 77.5946 },
        rider_capacity: opts.capacity ?? 2,
      },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  async function createOrder(customerToken: string, restaurantId: string, key: string, dropoff?: { lat: number; lng: number }) {
    return ctx.app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${customerToken}`,
        "idempotency-key": key,
      },
      payload: {
        restaurant_id: restaurantId,
        items: [{ name: "Masala Dosa", quantity: 2, price: 120 }],
        dropoff: dropoff ?? { lat: 12.978, lng: 77.601 },
      },
    });
  }

  async function payOrder(orderId: string, amount: number, eventId = `evt_${crypto.randomUUID()}`) {
    const body = { id: eventId, type: "payment.succeeded", data: { order_id: orderId, amount } };
    const { raw, header } = signWebhook("whsec_aiopen_r2_test", body);
    return ctx.app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": header,
      },
      payload: raw,
    });
  }

  it("exposes OpenAPI spec at /docs/json and Swagger UI at /docs", async () => {
    const spec = await ctx.app.inject({ method: "GET", url: "/docs/json" });
    expect(spec.statusCode).toBe(200);
    const json = spec.json();
    expect(json.openapi).toMatch(/^3\./);
    expect(json.paths["/api/orders"]).toBeDefined();
    expect(json.paths["/api/eval/actors"]).toBeDefined();
    expect(json.paths["/api/payments/webhook"]).toBeDefined();
    expect(json.paths["/api/support/ask"]).toBeDefined();

    const ui = await ctx.app.inject({ method: "GET", url: "/docs/" });
    expect(ui.statusCode).toBe(200);
    expect(ui.body).toContain("swagger-ui");
  });

  it("enforces auth, RBAC, and consistent error format (M1)", async () => {
    const unauth = await ctx.app.inject({ method: "GET", url: "/api/orders" });
    expect(unauth.statusCode).toBe(401);
    const errBody = unauth.json();
    expect(errBody.error).toMatchObject({ code: "UNAUTHORIZED", requestId: expect.any(String) });

    const reg = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "cust1@test.local", password: "password123", name: "Alice", role: "customer" },
    });
    expect(reg.statusCode).toBe(201);
    const { token } = reg.json();

    // Customer cannot call ops admin endpoint
    const forbidden = await ctx.app.inject({
      method: "GET",
      url: "/api/ops/delays",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe("FORBIDDEN");

    // Validation error on bad coords
    const actors = await seedActors({ riders: 1, restaurants: 0, customers: 0 });
    const badLoc = await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${actors.riders[0].id}/location`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` },
      payload: { lat: 999, lng: 77.5 },
    });
    expect(badLoc.statusCode).toBe(400);
    expect(badLoc.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("handles idempotent order creation and strict state machine transitions (M2)", async () => {
    const actors = await seedActors({ riders: 0, restaurants: 1, customers: 1 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const key = `idem_${crypto.randomUUID()}`;
    const first = await createOrder(cust.token, rest.id, key);
    expect(first.statusCode).toBe(201);
    const order1 = first.json();
    expect(order1).toMatchObject({ id: expect.any(String), status: "PLACED", total: expect.any(Number) });

    // Replay same key + same body -> same order, no duplicate
    const replay = await createOrder(cust.token, rest.id, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json().id).toBe(order1.id);

    // Same key + different body -> 409 conflict
    const conflict = await createOrder(cust.token, rest.id, key, { lat: 12.999, lng: 77.699 });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("IDEMPOTENCY_KEY_REUSED");

    // Illegal jump PLACED -> DELIVERED rejected
    const illegalJump = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "DELIVERED" },
    });
    expect(illegalJump.statusCode).toBe(409);
    expect(illegalJump.json().error.code).toBe("INVALID_TRANSITION");

    // Cannot ACCEPT before payment succeeds
    const unpaidAccept = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "ACCEPTED" },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe("PAYMENT_REQUIRED");

    // Customer can cancel PLACED order
    const cancel = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order1.id}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: "CANCELLED", reason: "Changed mind" },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe("CANCELLED");

    // Terminal state cannot transition again
    const afterCancel = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "READY" },
    });
    expect(afterCancel.statusCode).toBe(409);
  });

  it("verifies payment webhook HMAC, rejects forged/replayed events, processes idempotently (M6)", async () => {
    const actors = await seedActors({ riders: 0, restaurants: 1, customers: 1 });
    const created = (await createOrder(actors.customers[0].token, actors.restaurants[0].id, `pay_${Date.now()}`)).json();

    // 1. Forged signature rejected
    const forgedBody = { id: "evt_forged", type: "payment.succeeded", data: { order_id: created.id, amount: created.total } };
    const forgedRes = await ctx.app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` },
      payload: JSON.stringify(forgedBody),
    });
    expect(forgedRes.statusCode).toBe(401);
    expect(forgedRes.json().error.code).toBe("INVALID_SIGNATURE");

    // 2. Stale timestamp (replay attack) rejected
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const stale = signWebhook("whsec_aiopen_r2_test", forgedBody, oldTs);
    const staleRes = await ctx.app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": stale.header },
      payload: stale.raw,
    });
    expect(staleRes.statusCode).toBe(401);
    expect(staleRes.json().error.code).toBe("SIGNATURE_EXPIRED");

    // 3. Amount mismatch rejected
    const mismatchRes = await payOrder(created.id, created.total + 50, `evt_mismatch_${Date.now()}`);
    expect(mismatchRes.statusCode).toBe(400);
    expect(mismatchRes.json().error.code).toBe("AMOUNT_MISMATCH");

    // 4. Valid signed payment succeeds -> transitions PLACED -> ACCEPTED
    const evtId = `evt_valid_${Date.now()}`;
    const okRes = await payOrder(created.id, created.total, evtId);
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({ received: true, duplicate: false, orderStatus: "ACCEPTED", paymentStatus: "SUCCEEDED" });

    // 5. Duplicate event ID handled idempotently
    const dupRes = await payOrder(created.id, created.total, evtId);
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toMatchObject({ received: true, duplicate: true });
  });

  it("marks riders silent for 60s offline and removes them from spatial index (M3)", async () => {
    const actors = await seedActors({ riders: 1, restaurants: 0, customers: 0, lat: 13.5, lng: 78.5 });
    const rider = actors.riders[0];

    // Ping now -> online
    const ping = await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 13.5, lng: 78.5, speed: 6 },
    });
    expect(ping.statusCode).toBe(200);
    expect(ctx.geo.findNearby(13.5, 78.5, 2).map((r) => r.riderId)).toContain(rider.id);

    // Simulate 65 seconds passing
    const wentOffline = ctx.geo.sweepOffline(Date.now() + 65_000);
    expect(wentOffline).toContain(rider.id);
    expect(ctx.geo.findNearby(13.5, 78.5, 2, 50, Date.now() + 65_000).map((r) => r.riderId)).not.toContain(rider.id);

    const riderRow = ctx.db.prepare("SELECT status FROM riders WHERE id = ?").get(rider.id) as { status: string };
    expect(riderRow.status).toBe("OFFLINE");
  });

  it("dispatches asynchronously, cascades on timeout/late accept, prevents double assignment under race (M4 + G1)", async () => {
    const lat = 12.85;
    const lng = 77.66;
    const actors = await seedActors({ riders: 2, restaurants: 1, customers: 1, lat, lng, capacity: 1 });
    const [r1, r2] = actors.riders;
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const restRow = ctx.db.prepare("SELECT lat, lng FROM restaurants WHERE id = ?").get(rest.id) as { lat: number; lng: number };
    // Place r1 closest, r2 slightly further
    await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: restRow.lat + 0.0005, lng: restRow.lng + 0.0005 },
    });
    await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${r2.id}/location`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { lat: restRow.lat + 0.003, lng: restRow.lng + 0.003 },
    });

    const order = (await createOrder(cust.token, rest.id, `disp_${Date.now()}`, { lat: restRow.lat + 0.01, lng: restRow.lng + 0.01 })).json();
    await payOrder(order.id, order.total);

    // Move to READY -> enqueues async dispatch
    const readyRes = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "READY" },
    });
    expect(readyRes.statusCode).toBe(200);

    // Nearest rider r1 should get offer
    const offer1 = await waitFor(async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/riders/${r1.id}/offers`,
        headers: { authorization: `Bearer ${r1.token}` },
      });
      const list = res.json().offers as Array<{ offer_id: string; order_id: string }>;
      return list.find((o) => o.order_id === order.id) ?? null;
    });
    expect(offer1.order_id).toBe(order.id);

    // Wait past offerTimeoutMs (500ms) -> offer expires & cascades to r2
    await new Promise((r) => setTimeout(r, 650));

    // Late accept from r1 must be rejected with OFFER_EXPIRED
    const lateAccept = await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${r1.id}/offers/${offer1.offer_id}/accept`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe("OFFER_EXPIRED");

    // r2 should now receive the cascaded offer
    const offer2 = await waitFor(async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/riders/${r2.id}/offers`,
        headers: { authorization: `Bearer ${r2.token}` },
      });
      const list = res.json().offers as Array<{ offer_id: string; order_id: string }>;
      return list.find((o) => o.order_id === order.id) ?? null;
    });

    // Race test: fire 10 parallel accept calls on the same offer -> strictly 1 succeeds!
    const races = await Promise.all(
      Array.from({ length: 10 }, () =>
        ctx.app.inject({
          method: "POST",
          url: `/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`,
          headers: { authorization: `Bearer ${r2.token}` },
        }),
      ),
    );
    const successes = races.filter((r) => r.statusCode === 200);
    expect(successes).toHaveLength(1);

    const acceptedOffers = ctx.db
      .prepare("SELECT COUNT(*) as cnt FROM dispatch_offers WHERE order_id = ? AND status = 'ACCEPTED'")
      .get(order.id) as { cnt: number };
    expect(acceptedOffers.cnt).toBe(1);

    // Complete delivery lifecycle: READY -> PICKED_UP -> DELIVERED
    const picked = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { status: "PICKED_UP" },
    });
    expect(picked.statusCode).toBe(200);
    expect(picked.json().status).toBe("PICKED_UP");

    const delivered = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { status: "DELIVERED" },
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().status).toBe("DELIVERED");

    // Rider slot released back to 0
    const r2Row = ctx.db.prepare("SELECT active_orders FROM riders WHERE id = ?").get(r2.id) as { active_orders: number };
    expect(r2Row.active_orders).toBe(0);
  });

  it("streams live status, rider location, and ETA via SSE (M5) and answers grounded AI support (M7)", async () => {
    const lat = 12.71;
    const lng = 77.52;
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, lat, lng, capacity: 2 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const restRow = ctx.db.prepare("SELECT lat, lng FROM restaurants WHERE id = ?").get(rest.id) as { lat: number; lng: number };
    await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: restRow.lat + 0.001, lng: restRow.lng + 0.001 },
    });

    const order = (await createOrder(cust.token, rest.id, `sse_${Date.now()}`, { lat: restRow.lat + 0.015, lng: restRow.lng + 0.015 })).json();

    // Open real SSE stream over HTTP
    const controller = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/orders/${order.id}/track?token=${encodeURIComponent(cust.token)}`, {
      signal: controller.signal,
    });
    expect(sseResp.status).toBe(200);
    expect(sseResp.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";

    const readLoop = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          collected += decoder.decode(value, { stream: true });
          if (collected.includes("event: location") && collected.includes("event: eta")) break;
        }
      } catch {
        // abort expected once finished
      }
    })();

    await payOrder(order.id, order.total);
    await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "READY" },
    });

    const offer = await waitFor(async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      return (res.json().offers as Array<{ offer_id: string; order_id: string }>).find((o) => o.order_id === order.id) ?? null;
    });

    await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    // Send live GPS ping -> triggers SSE `location` & `eta` events
    await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: restRow.lat + 0.004, lng: restRow.lng + 0.004, speed: 8 },
    });

    await Promise.race([readLoop, new Promise((r) => setTimeout(r, 1500))]);
    controller.abort();

    expect(collected).toContain("event: snapshot");
    expect(collected).toContain("event: status");
    expect(collected).toContain("event: location");
    expect(collected).toContain("event: eta");

    // AI Support answers strictly from real DB tool calls
    const support = await ctx.app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { order_id: order.id, question: "Where is my order and why is it late?" },
    });
    expect(support.statusCode).toBe(200);
    const supportJson = support.json();
    expect(supportJson.grounded).toBe(true);
    expect(supportJson.order_status).toBe("READY");
    expect(supportJson.answer).toContain("READY");
    expect(supportJson.answer).toContain(rider.id);
    expect(supportJson.tools_used.map((t: { name: string }) => t.name)).toContain("get_order_status");
    expect(supportJson.tools_used.map((t: { name: string }) => t.name)).toContain("classify_delay_reason");
  });

  it("supports Bonus route batching (2 compatible orders to 1 rider)", async () => {
    const lat = 13.1;
    const lng = 77.7;
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, lat, lng, capacity: 2 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const restRow = ctx.db.prepare("SELECT lat, lng FROM restaurants WHERE id = ?").get(rest.id) as { lat: number; lng: number };
    await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: restRow.lat + 0.0004, lng: restRow.lng + 0.0004 },
    });

    const o1 = (await createOrder(cust.token, rest.id, `bat1_${Date.now()}`, { lat: restRow.lat + 0.008, lng: restRow.lng + 0.008 })).json();
    const o2 = (await createOrder(cust.token, rest.id, `bat2_${Date.now()}`, { lat: restRow.lat + 0.009, lng: restRow.lng + 0.009 })).json();

    await payOrder(o1.id, o1.total);
    await payOrder(o2.id, o2.total);

    await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${o1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "READY" },
    });

    const offer1 = await waitFor(async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      return (res.json().offers as Array<{ offer_id: string; order_id: string }>).find((o) => o.order_id === o1.id) ?? null;
    });

    await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/offers/${offer1.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    // Now mark second compatible order READY -> should batch onto same rider!
    await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${o2.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "READY" },
    });

    const offer2 = await waitFor(async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      return (
        (res.json().offers as Array<{ offer_id: string; order_id: string; is_batched: boolean }>).find(
          (o) => o.order_id === o2.id,
        ) ?? null
      );
    });

    expect(offer2.is_batched).toBe(true);
    const accept2 = await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/offers/${offer2.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(accept2.statusCode).toBe(200);
    expect(accept2.json().is_batched).toBe(true);

    const riderRow = ctx.db.prepare("SELECT active_orders, capacity FROM riders WHERE id = ?").get(rider.id) as {
      active_orders: number;
      capacity: number;
    };
    expect(riderRow.active_orders).toBe(2);
    expect(riderRow.active_orders).toBeLessThanOrEqual(riderRow.capacity);
  });

  it("enforces eval hook flag when ENABLE_EVAL_HOOKS=false", async () => {
    const disabledCtx = await buildApp(makeTestConfig({ enableEvalHooks: false }));
    const res = await disabledCtx.app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: 1, restaurants: 1, customers: 1 },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("EVAL_HOOKS_DISABLED");
    await disabledCtx.closeAll();
  });
});

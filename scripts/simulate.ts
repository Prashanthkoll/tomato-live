/**
 * G2 Load & Concurrency Simulator for Tomato Live.
 * Spawns 100 moving riders and 300 orders against a live server URL,
 * sends HMAC-signed payment webhooks, triggers async dispatch, accepts offers,
 * moves riders toward pickup/dropoff, and verifies:
 *   - 0 double assignments
 *   - 0 rider capacity violations
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 npm run simulate
 *   (or leave BASE_URL empty to spin up an isolated in-process server automatically)
 */
import crypto from "node:crypto";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { computeWebhookSignature } from "../src/payments.js";

const RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const ORDERS = Number(process.env.SIM_ORDERS ?? 300);
const RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 15);
const CUSTOMERS = Number(process.env.SIM_CUSTOMERS ?? 50);
const CAPACITY = Number(process.env.SIM_CAPACITY ?? 2);
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

async function httpJson<T>(url: string, opts?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, opts);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<void>) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

async function main() {
  let baseUrl = process.env.BASE_URL;
  let localCtx: Awaited<ReturnType<typeof buildApp>> | null = null;

  if (!baseUrl) {
    const cfg = loadConfig();
    cfg.dbPath = ":memory:";
    cfg.nodeEnv = "test";
    cfg.enableEvalHooks = true;
    cfg.paymentWebhookSecret = SECRET;
    cfg.rateLimitEnabled = false;
    localCtx = await buildApp(cfg);
    localCtx.startBackgroundTasks();
    baseUrl = await localCtx.app.listen({ port: 0, host: "127.0.0.1" });
    console.log(`[sim] Started in-process server at ${baseUrl}`);
  } else {
    console.log(`[sim] Targeting live server at ${baseUrl}`);
  }

  const startedAt = Date.now();
  try {
    // 1. Seed actors via official eval hook
    const center = { lat: 12.9716, lng: 77.5946 };
    const { data: actors, status: seedStatus } = await httpJson<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>(`${baseUrl}/api/eval/actors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        riders: RIDERS,
        restaurants: RESTAURANTS,
        customers: CUSTOMERS,
        near: center,
        rider_capacity: CAPACITY,
      }),
    });
    if (seedStatus !== 200) throw new Error(`Seed actors failed with ${seedStatus}`);
    console.log(`[sim] Seeded ${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`);

    // 2. Initial moving GPS pings from all riders
    await runPool(actors.riders, 25, async (rider, i) => {
      const lat = center.lat + ((i % 10) - 5) * 0.002;
      const lng = center.lng + (Math.floor(i / 10) - 5) * 0.002;
      await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat, lng, speed: 6 + (i % 5) }),
      });
    });

    // 3. Create, pay, and mark READY for all orders
    interface CreatedOrder {
      id: string;
      total: number;
      restaurantToken: string;
      assignedRiderId?: string;
    }
    const createdOrders: CreatedOrder[] = [];
    await runPool(Array.from({ length: ORDERS }, (_, i) => i), 20, async (i) => {
      const cust = actors.customers[i % actors.customers.length];
      const rest = actors.restaurants[i % actors.restaurants.length];
      const { status, data } = await httpJson<{ id: string; total: number }>(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": `sim-${startedAt}-${i}`,
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: "Biryani", quantity: 1, price: 240 }],
          dropoff: {
            lat: center.lat + (Math.random() - 0.5) * 0.02,
            lng: center.lng + (Math.random() - 0.5) * 0.02,
          },
        }),
      });
      if (status !== 201 && status !== 200) throw new Error(`Create order failed: ${status}`);

      // HMAC-signed payment webhook
      const payload = { id: `evt_sim_${startedAt}_${i}`, type: "payment.succeeded", data: { order_id: data.id, amount: data.total } };
      const raw = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000);
      const sig = computeWebhookSignature(SECRET, ts, raw);
      const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Signature": `t=${ts},v1=${sig}` },
        body: raw,
      });
      if (!payRes.ok) throw new Error(`Webhook failed: ${payRes.status}`);

      // Mark READY -> enqueues async dispatch worker
      const readyRes = await fetch(`${baseUrl}/api/orders/${data.id}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: "READY" }),
      });
      if (!readyRes.ok) throw new Error(`READY failed: ${readyRes.status}`);

      createdOrders.push({ id: data.id, total: data.total, restaurantToken: rest.token });
    });

    console.log(`[sim] Created, paid, and marked READY: ${createdOrders.length} orders`);

    // 4. Rider polling + accept + deliver loop until all orders complete or timeout
    const riderActive = new Map<string, Array<{ orderId: string; token: string }>>();
    const orderAssignments = new Map<string, Set<string>>();
    let doubleAssignments = 0;
    let capacityViolations = 0;
    let deliveredCount = 0;

    const deadline = Date.now() + 60_000;
    let tick = 0;
    while (deliveredCount < createdOrders.length && Date.now() < deadline) {
      tick++;
      await runPool(actors.riders, 25, async (rider, idx) => {
        // Periodic moving GPS ping
        const lat = center.lat + ((idx % 10) - 5) * 0.002 + Math.sin(tick + idx) * 0.0005;
        const lng = center.lng + (Math.floor(idx / 10) - 5) * 0.002 + Math.cos(tick + idx) * 0.0005;
        await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat, lng, speed: 7 }),
        });

        // Poll offers and try to accept
        const { data: offersResp } = await httpJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `${baseUrl}/api/riders/${rider.id}/offers`,
          { headers: { Authorization: `Bearer ${rider.token}` } },
        );

        for (const offer of offersResp.offers ?? []) {
          const acc = await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: "POST",
            headers: { Authorization: `Bearer ${rider.token}` },
          });
          if (acc.ok) {
            const set = orderAssignments.get(offer.order_id) ?? new Set<string>();
            set.add(rider.id);
            orderAssignments.set(offer.order_id, set);
            if (set.size > 1) doubleAssignments++;

            const active = riderActive.get(rider.id) ?? [];
            active.push({ orderId: offer.order_id, token: rider.token });
            riderActive.set(rider.id, active);
            if (active.length > rider.capacity) capacityViolations++;
          }
        }

        // Progress active orders to PICKED_UP -> DELIVERED to free capacity
        const active = riderActive.get(rider.id) ?? [];
        if (active.length > 0) {
          const next = active.shift()!;
          const p = await fetch(`${baseUrl}/api/orders/${next.orderId}/status`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
            body: JSON.stringify({ status: "PICKED_UP" }),
          });
          if (p.ok) {
            const d = await fetch(`${baseUrl}/api/orders/${next.orderId}/status`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
              body: JSON.stringify({ status: "DELIVERED" }),
            });
            if (d.ok) deliveredCount++;
          }
        }
      });

      if (tick % 3 === 0 || deliveredCount === createdOrders.length) {
        console.log(`[sim] tick=${tick} assigned=${orderAssignments.size}/${ORDERS} delivered=${deliveredCount}/${ORDERS}`);
      }
      if (deliveredCount < createdOrders.length) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    const { data: metrics } = await httpJson<Record<string, unknown>>(`${baseUrl}/api/metrics`);
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);

    console.log("\n=== SIMULATION SUMMARY ===");
    console.log(`Elapsed:             ${elapsedSec}s`);
    console.log(`Orders created:      ${createdOrders.length}`);
    console.log(`Orders assigned:     ${orderAssignments.size}`);
    console.log(`Orders delivered:    ${deliveredCount}`);
    console.log(`Double assignments:  ${doubleAssignments}`);
    console.log(`Capacity violations: ${capacityViolations}`);
    console.log(`Metrics:             ${JSON.stringify(metrics)}`);

    if (doubleAssignments > 0 || capacityViolations > 0) {
      process.exitCode = 1;
      console.error("[sim] FAILED invariant check!");
    } else {
      console.log("[sim] PASSED — zero double assignments, zero capacity violations.");
    }
  } finally {
    if (localCtx) await localCtx.closeAll();
  }
}

main().catch((err) => {
  console.error("[sim] Fatal error:", err);
  process.exit(1);
});

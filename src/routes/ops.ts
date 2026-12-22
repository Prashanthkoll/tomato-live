import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config.js";
import type { Db } from "../db.js";
import type { GeoStore } from "../geo.js";
import type { DispatchQueue } from "../queue.js";

export function registerOpsRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  geo: GeoStore,
  dispatch: DispatchQueue,
) {
  const startedAt = Date.now();

  app.get(
    "/",
    { schema: { hide: true } },
    async () => ({
      service: "tomato-live",
      status: "ok",
      dashboard: "/dashboard",
      docs: "/docs",
      health: "/health",
      metrics: "/api/metrics",
    }),
  );

  // Live portfolio dashboard (static assets from public/)
  const publicDir = path.resolve(process.cwd(), "public");
  const serveStatic = (filename: string, contentType: string) => async (_req: unknown, reply: { type: (t: string) => { send: (b: string) => unknown }; status: (c: number) => { send: (b: string) => unknown } }) => {
    const filePath = path.join(publicDir, filename);
    if (!fs.existsSync(filePath)) {
      return reply.status(404).send("Dashboard asset not found");
    }
    return reply.type(contentType).send(fs.readFileSync(filePath, "utf8"));
  };

  app.get("/dashboard", { schema: { hide: true } }, serveStatic("index.html", "text/html; charset=utf-8"));
  app.get("/dashboard/", { schema: { hide: true } }, serveStatic("index.html", "text/html; charset=utf-8"));
  app.get("/dashboard/styles.css", { schema: { hide: true } }, serveStatic("styles.css", "text/css; charset=utf-8"));
  app.get("/dashboard/app.js", { schema: { hide: true } }, serveStatic("app.js", "application/javascript; charset=utf-8"));

  app.get(
    "/health",
    {
      schema: {
        tags: ["Ops"],
        summary: "Health check",
      },
    },
    async () => ({
      status: "ok",
      uptime_sec: Math.round((Date.now() - startedAt) / 1000),
      eval_hooks_enabled: config.enableEvalHooks,
      ai_provider: config.geminiApiKey ? `gemini (${config.geminiModel})` : "deterministic-tools",
      geo: geo.stats(),
      dispatch: dispatch.stats(),
    }),
  );

  app.get(
    "/api/metrics",
    {
      schema: {
        tags: ["Ops"],
        summary: "Runtime metrics for orders, dispatch queue, riders, and surge",
      },
    },
    async () => {
      const orderCounts = db
        .prepare("SELECT status, COUNT(*) as count FROM orders GROUP BY status")
        .all() as Array<{ status: string; count: number }>;

      const counts: Record<string, number> = {};
      for (const row of orderCounts) counts[row.status] = row.count;

      const riderLoad = db
        .prepare("SELECT COALESCE(SUM(active_orders), 0) as active, COALESCE(SUM(capacity), 0) as total FROM riders WHERE status = 'ONLINE'")
        .get() as { active: number; total: number };

      return {
        uptime_sec: Math.round((Date.now() - startedAt) / 1000),
        orders_by_status: counts,
        geo: geo.stats(),
        rider_capacity_online: {
          active_orders: riderLoad.active,
          total_capacity: riderLoad.total,
        },
        dispatch: dispatch.stats(),
      };
    },
  );

  app.get(
    "/api/restaurants",
    {
      schema: {
        tags: ["Ops"],
        summary: "List available restaurants",
      },
    },
    async () => {
      const rows = db
        .prepare("SELECT id, name, lat, lng, avg_prep_sec, created_at FROM restaurants ORDER BY created_at DESC LIMIT 100")
        .all();
      return { restaurants: rows };
    },
  );

  // Read-only live snapshot for /dashboard so seeded DB state renders immediately on load (no tokens/PII)
  app.get(
    "/api/ops/snapshot",
    {
      schema: {
        hide: true,
      },
    },
    async () => {
      const restaurants = db
        .prepare("SELECT id, name, lat, lng, avg_prep_sec FROM restaurants ORDER BY created_at DESC LIMIT 50")
        .all();

      const riderRows = db
        .prepare("SELECT id, name, status, capacity, active_orders, lat, lng, last_seen_at FROM riders ORDER BY created_at DESC LIMIT 100")
        .all() as Array<{
        id: string;
        name: string;
        status: string;
        capacity: number;
        active_orders: number;
        lat: number | null;
        lng: number | null;
        last_seen_at: number | null;
      }>;

      const riders = riderRows.map((r) => {
        const live = geo.getRider(r.id);
        return {
          id: r.id,
          name: r.name,
          status: live ? (live.online ? "ONLINE" : "OFFLINE") : r.status,
          capacity: r.capacity,
          active_orders: r.active_orders,
          lat: live?.lat ?? r.lat,
          lng: live?.lng ?? r.lng,
          last_seen_at: live?.lastSeenAt
            ? new Date(live.lastSeenAt).toISOString()
            : r.last_seen_at
              ? new Date(r.last_seen_at).toISOString()
              : null,
        };
      });

      const orderRows = db
        .prepare(
          `SELECT id, restaurant_id, assigned_rider_id, status, payment_status, total, surge_multiplier,
                  is_batched, dropoff_lat, dropoff_lng, eta_seconds, delay_reason, placed_at, updated_at
           FROM orders ORDER BY placed_at DESC LIMIT 50`,
        )
        .all() as Array<{
        id: string;
        restaurant_id: string;
        assigned_rider_id: string | null;
        status: string;
        payment_status: string;
        total: number;
        surge_multiplier: number;
        is_batched: number;
        dropoff_lat: number;
        dropoff_lng: number;
        eta_seconds: number | null;
        delay_reason: string | null;
        placed_at: number;
        updated_at: number;
      }>;

      const orders = orderRows.map((o) => ({
        id: o.id,
        restaurant_id: o.restaurant_id,
        assigned_rider_id: o.assigned_rider_id,
        status: o.status,
        payment_status: o.payment_status,
        total: Number(o.total.toFixed(2)),
        surge_multiplier: o.surge_multiplier,
        is_batched: Boolean(o.is_batched),
        dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
        eta_seconds: o.eta_seconds,
        delay_reason: o.delay_reason,
        placed_at: new Date(o.placed_at).toISOString(),
        updated_at: new Date(o.updated_at).toISOString(),
      }));

      return { restaurants, riders, orders };
    },
  );
}

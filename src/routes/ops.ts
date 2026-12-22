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
      docs: "/docs",
      health: "/health",
      metrics: "/api/metrics",
    }),
  );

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
}

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { makeAuthGuard } from "../auth.js";
import type { AppConfig } from "../config.js";
import type { Db, OrderRow } from "../db.js";
import { AppError } from "../errors.js";
import type { GeoStore } from "../geo.js";
import type { SlidingWindowRateLimiter } from "../rate-limit.js";
import { answerSupportQuestion, toolClassifyDelayReason } from "../support.js";

const askSchema = z.object({
  order_id: z.string().min(1).optional(),
  question: z.string().min(1).max(1000),
});

export function registerSupportRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  geo: GeoStore,
  limiter: SlidingWindowRateLimiter,
) {
  const supportLimit = limiter.preHandler("support_ask", { max: 30, windowMs: 60_000 });

  app.post(
    "/api/support/ask",
    {
      preHandler: [makeAuthGuard(config), supportLimit],
      schema: {
        tags: ["AI Support"],
        summary: "Answer order status & delay questions strictly from live DB tool calls",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["question"],
          properties: {
            order_id: { type: "string" },
            question: { type: "string", examples: ["Where is my order and why is it late?"] },
          },
        },
      },
    },
    async (request) => {
      const body = askSchema.parse(request.body);
      const auth = request.auth!;

      let orderId = body.order_id;
      if (!orderId) {
        // Infer order id from question text if present, else customer's latest order
        const match = body.question.match(/ord_[a-zA-Z0-9]+/);
        if (match) {
          orderId = match[0];
        } else {
          const latest = db
            .prepare("SELECT id FROM orders WHERE customer_id = ? ORDER BY placed_at DESC LIMIT 1")
            .get(auth.sub) as { id: string } | undefined;
          orderId = latest?.id;
        }
      }

      if (!orderId) {
        throw new AppError(400, "MISSING_ORDER_ID", "Please provide order_id or reference an existing order");
      }

      const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow | undefined;
      if (order && auth.role === "customer" && order.customer_id !== auth.sub) {
        throw new AppError(403, "FORBIDDEN", "You can only ask support about your own orders");
      }

      return answerSupportQuestion(config, db, geo, orderId, body.question);
    },
  );

  // Ops endpoint: classified delay reasons across all active/recent orders
  app.get(
    "/api/ops/delays",
    {
      preHandler: [makeAuthGuard(config, { roles: ["admin"] })],
      schema: {
        tags: ["Ops"],
        summary: "Ops delay classification summary across orders",
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const orders = db
        .prepare("SELECT id, status FROM orders ORDER BY updated_at DESC LIMIT 200")
        .all() as Array<{ id: string; status: string }>;

      const breakdown: Record<string, number> = {};
      const delayedOrders: Array<{
        order_id: string;
        status: string;
        category: string;
        severity: string;
        reason: string;
      }> = [];

      for (const o of orders) {
        const cls = toolClassifyDelayReason(db, geo, o.id);
        breakdown[cls.category] = (breakdown[cls.category] ?? 0) + 1;
        if (cls.category !== "ON_TIME" && cls.category !== "CANCELLED") {
          delayedOrders.push({
            order_id: o.id,
            status: o.status,
            category: cls.category,
            severity: cls.severity,
            reason: cls.reason,
          });
        }
      }

      return { total_inspected: orders.length, breakdown, delayed_orders: delayedOrders };
    },
  );
}

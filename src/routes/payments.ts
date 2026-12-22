import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { Db } from "../db.js";
import { AppError } from "../errors.js";
import type { TrackingEventBus } from "../events.js";
import { processPaymentWebhook, verifyWebhookSignature } from "../payments.js";

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative(),
  }),
});

export function registerPaymentRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  bus: TrackingEventBus,
) {
  app.post(
    "/api/payments/webhook",
    {
      schema: {
        tags: ["Payments"],
        summary: "Receive HMAC-SHA256 signed payment webhook (idempotent + replay-protected)",
        headers: {
          type: "object",
          properties: {
            "x-signature": {
              type: "string",
              description: "t=<unix seconds>,v1=<hex HMAC-SHA256(secret, '<t>.<raw body>')>",
            },
          },
        },
        body: {
          type: "object",
          required: ["id", "type", "data"],
          properties: {
            id: { type: "string" },
            type: { type: "string", examples: ["payment.succeeded"] },
            data: {
              type: "object",
              required: ["order_id", "amount"],
              properties: {
                order_id: { type: "string" },
                amount: { type: "number" },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const rawBody = request.rawBody;
      if (typeof rawBody !== "string") {
        throw new AppError(400, "INVALID_BODY", "Missing raw request body for signature verification");
      }

      const sigHeader = request.headers["x-signature"];
      verifyWebhookSignature(config, typeof sigHeader === "string" ? sigHeader : undefined, rawBody);

      const parsed = webhookSchema.parse(request.body);
      return processPaymentWebhook(db, bus, parsed);
    },
  );
}

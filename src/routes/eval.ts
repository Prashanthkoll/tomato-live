import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hashPassword, signToken } from "../auth.js";
import type { AppConfig } from "../config.js";
import type { Db } from "../db.js";
import { AppError } from "../errors.js";
import type { GeoStore } from "../geo.js";

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(5).default(2),
});

export function registerEvalRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  geo: GeoStore,
) {
  app.post(
    "/api/eval/actors",
    {
      schema: {
        tags: ["Evaluation"],
        summary: "Seed test actors (enabled via ENABLE_EVAL_HOOKS=true)",
        body: {
          type: "object",
          properties: {
            riders: { type: "integer", minimum: 0, maximum: 500 },
            restaurants: { type: "integer", minimum: 0, maximum: 100 },
            customers: { type: "integer", minimum: 0, maximum: 500 },
            near: {
              type: "object",
              properties: {
                lat: { type: "number" },
                lng: { type: "number" },
              },
            },
            rider_capacity: { type: "integer", minimum: 1, maximum: 5 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!config.enableEvalHooks) {
        throw new AppError(403, "EVAL_HOOKS_DISABLED", "Eval hooks are disabled on this deployment");
      }

      const body = evalActorsSchema.parse(request.body ?? {});
      const now = Date.now();
      const batchId = crypto.randomBytes(4).toString("hex");
      // Pre-hash one password for fast bulk actor creation
      const defaultHash = hashPassword(`eval_${batchId}`);

      const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurantsOut: Array<{ id: string; token: string }> = [];
      const customersOut: Array<{ id: string; token: string }> = [];

      const insertUser = db.prepare(
        "INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const insertRider = db.prepare(
        `INSERT INTO riders (id, user_id, name, capacity, active_orders, status, lat, lng, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, 0, 'ONLINE', ?, ?, ?, ?)`,
      );
      const insertRestaurant = db.prepare(
        "INSERT INTO restaurants (id, owner_user_id, name, lat, lng, avg_prep_sec, created_at) VALUES (?, ?, ?, ?, ?, 600, ?)",
      );

      const tx = db.transaction(() => {
        for (let i = 0; i < body.riders; i++) {
          const userId = `usr_r_${batchId}_${i}`;
          const riderId = `rdr_${batchId}_${i}`;
          // Scatter riders within ~1.5 km around `near`
          const jitterLat = ((i % 7) - 3) * 0.002 + (Math.random() - 0.5) * 0.004;
          const jitterLng = ((Math.floor(i / 7) % 7) - 3) * 0.002 + (Math.random() - 0.5) * 0.004;
          const lat = body.near.lat + jitterLat;
          const lng = body.near.lng + jitterLng;

          insertUser.run(userId, `${riderId}@eval.tomato.local`, defaultHash, "rider", `Eval Rider ${i + 1}`, now);
          insertRider.run(riderId, userId, `Eval Rider ${i + 1}`, body.rider_capacity, lat, lng, now, now);

          const token = signToken(config, {
            sub: userId,
            role: "rider",
            actorId: riderId,
            name: `Eval Rider ${i + 1}`,
          });
          ridersOut.push({ id: riderId, token, capacity: body.rider_capacity });

          // Register in live spatial grid immediately so dispatch works without extra warm-up
          geo.updateLocation(riderId, lat, lng, { timestamp: now, flushNow: false });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const userId = `usr_m_${batchId}_${i}`;
          const restId = `rst_${batchId}_${i}`;
          const jitterLat = (Math.random() - 0.5) * 0.008;
          const jitterLng = (Math.random() - 0.5) * 0.008;
          const lat = body.near.lat + jitterLat;
          const lng = body.near.lng + jitterLng;

          insertUser.run(
            userId,
            `${restId}@eval.tomato.local`,
            defaultHash,
            "restaurant",
            `Eval Restaurant ${i + 1}`,
            now,
          );
          insertRestaurant.run(restId, userId, `Eval Restaurant ${i + 1}`, lat, lng, now);

          const token = signToken(config, {
            sub: userId,
            role: "restaurant",
            actorId: restId,
            name: `Eval Restaurant ${i + 1}`,
          });
          restaurantsOut.push({ id: restId, token });
        }

        for (let i = 0; i < body.customers; i++) {
          const userId = `usr_c_${batchId}_${i}`;
          insertUser.run(userId, `${userId}@eval.tomato.local`, defaultHash, "customer", `Eval Customer ${i + 1}`, now);
          const token = signToken(config, {
            sub: userId,
            role: "customer",
            actorId: userId,
            name: `Eval Customer ${i + 1}`,
          });
          customersOut.push({ id: userId, token });
        }
      });

      tx.immediate();

      return reply.status(200).send({
        riders: ridersOut,
        restaurants: restaurantsOut,
        customers: customersOut,
      });
    },
  );
}

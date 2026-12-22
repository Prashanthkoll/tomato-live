import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hashPassword, makeAuthGuard, signToken, verifyPassword } from "../auth.js";
import type { AppConfig } from "../config.js";
import type { Db, UserRole } from "../db.js";
import { AppError } from "../errors.js";
import type { SlidingWindowRateLimiter } from "../rate-limit.js";

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(["customer", "restaurant", "rider", "admin"]).default("customer"),
  // Optional restaurant fields when role=restaurant
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  // Optional rider field when role=rider
  capacity: z.number().int().min(1).max(5).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  limiter: SlidingWindowRateLimiter,
) {
  const authRateLimit = limiter.preHandler("auth", { max: 40, windowMs: 60_000 });

  app.post(
    "/api/auth/register",
    {
      preHandler: [authRateLimit],
      schema: {
        tags: ["Auth"],
        summary: "Register a user (customer, restaurant, rider, admin)",
        body: {
          type: "object",
          required: ["email", "password", "name"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 6 },
            name: { type: "string" },
            role: { type: "string", enum: ["customer", "restaurant", "rider", "admin"] },
            lat: { type: "number" },
            lng: { type: "number" },
            capacity: { type: "integer", minimum: 1, maximum: 5 },
          },
        },
      },
    },
    async (request, reply) => {
      const body = registerSchema.parse(request.body);
      const now = Date.now();
      const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(body.email.toLowerCase());
      if (existing) {
        throw new AppError(409, "EMAIL_EXISTS", "An account with this email already exists");
      }

      const userId = `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      let actorId = userId;

      const tx = db.transaction(() => {
        db.prepare(
          "INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(userId, body.email.toLowerCase(), hashPassword(body.password), body.role, body.name, now);

        if (body.role === "restaurant") {
          const restId = `rst_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
          db.prepare(
            "INSERT INTO restaurants (id, owner_user_id, name, lat, lng, avg_prep_sec, created_at) VALUES (?, ?, ?, ?, ?, 600, ?)",
          ).run(restId, userId, body.name, body.lat ?? 12.9716, body.lng ?? 77.5946, now);
          actorId = restId;
        } else if (body.role === "rider") {
          const riderId = `rdr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
          db.prepare(
            "INSERT INTO riders (id, user_id, name, capacity, active_orders, status, created_at) VALUES (?, ?, ?, ?, 0, 'OFFLINE', ?)",
          ).run(riderId, userId, body.name, body.capacity ?? 2, now);
          actorId = riderId;
        }
      });
      tx.immediate();

      const token = signToken(config, {
        sub: userId,
        role: body.role as UserRole,
        actorId,
        name: body.name,
      });

      return reply.status(201).send({
        user: { id: userId, email: body.email.toLowerCase(), name: body.name, role: body.role, actor_id: actorId },
        token,
      });
    },
  );

  app.post(
    "/api/auth/login",
    {
      preHandler: [authRateLimit],
      schema: {
        tags: ["Auth"],
        summary: "Login and obtain a JWT token",
        body: {
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string" },
          },
        },
      },
    },
    async (request) => {
      const body = loginSchema.parse(request.body);
      const user = db
        .prepare("SELECT id, email, password_hash, role, name FROM users WHERE email = ?")
        .get(body.email.toLowerCase()) as
        | { id: string; email: string; password_hash: string; role: UserRole; name: string }
        | undefined;

      if (!user || !verifyPassword(body.password, user.password_hash)) {
        throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
      }

      let actorId = user.id;
      if (user.role === "restaurant") {
        const rest = db.prepare("SELECT id FROM restaurants WHERE owner_user_id = ?").get(user.id) as
          | { id: string }
          | undefined;
        if (rest) actorId = rest.id;
      } else if (user.role === "rider") {
        const rider = db.prepare("SELECT id FROM riders WHERE user_id = ?").get(user.id) as
          | { id: string }
          | undefined;
        if (rider) actorId = rider.id;
      }

      const token = signToken(config, {
        sub: user.id,
        role: user.role,
        actorId,
        name: user.name,
      });

      return {
        user: { id: user.id, email: user.email, name: user.name, role: user.role, actor_id: actorId },
        token,
      };
    },
  );

  app.get(
    "/api/auth/me",
    {
      preHandler: [makeAuthGuard(config)],
      schema: {
        tags: ["Auth"],
        summary: "Inspect current authenticated identity",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => ({ user: request.auth }),
  );
}

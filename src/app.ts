import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance } from "fastify";
import type { AppConfig } from "./config.js";
import { openDatabase, type Db } from "./db.js";
import { formatErrorBody, handleError } from "./errors.js";
import { TrackingEventBus } from "./events.js";
import { GeoStore } from "./geo.js";
import { DispatchQueue } from "./queue.js";
import { SlidingWindowRateLimiter } from "./rate-limit.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerEvalRoutes } from "./routes/eval.js";
import { registerOpsRoutes } from "./routes/ops.js";
import { registerOrderRoutes } from "./routes/orders.js";
import { registerPaymentRoutes } from "./routes/payments.js";
import { registerRiderRoutes } from "./routes/riders.js";
import { registerSupportRoutes } from "./routes/support.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export interface TomatoAppContext {
  app: FastifyInstance;
  db: Db;
  config: AppConfig;
  geo: GeoStore;
  bus: TrackingEventBus;
  dispatch: DispatchQueue;
  limiter: SlidingWindowRateLimiter;
  startBackgroundTasks: () => void;
  closeAll: () => Promise<void>;
}

export async function buildApp(config: AppConfig): Promise<TomatoAppContext> {
  const db = openDatabase(config.dbPath);
  const geo = new GeoStore(db, config.riderOfflineAfterMs);
  geo.hydrateFromDb();

  const bus = new TrackingEventBus();
  const dispatch = new DispatchQueue(db, config, geo, bus);
  const limiter = new SlidingWindowRateLimiter(config.rateLimitEnabled);

  const app = Fastify({
    logger:
      config.nodeEnv === "test"
        ? false
        : {
            level: "info",
            redact: ["req.headers.authorization", "req.headers['x-signature']"],
          },
    trustProxy: true,
  });

  // Preserve raw JSON string for exact HMAC-SHA256 webhook verification
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const raw = typeof body === "string" ? body : body.toString("utf8");
    req.rawBody = raw;
    if (!raw || raw.trim() === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      const parseErr = err as Error & { statusCode?: number };
      parseErr.statusCode = 400;
      done(parseErr, undefined);
    }
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Tomato Live API",
        description:
          "Order dispatch, high-frequency rider location tracking, SSE live ETA, HMAC-signed payment webhooks, and grounded AI support.",
        version: "1.0.0",
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
    uiConfig: {
      docExpansion: "list",
      deepLinking: true,
    },
  });

  app.setErrorHandler(handleError);
  app.setNotFoundHandler((request, reply) => {
    return reply
      .status(404)
      .send(formatErrorBody("NOT_FOUND", `Route ${request.method} ${request.url} not found`, request.id));
  });

  // Register feature modules
  registerOpsRoutes(app, db, config, geo, dispatch);
  registerAuthRoutes(app, db, config, limiter);
  registerOrderRoutes(app, db, config, geo, bus, dispatch, limiter);
  registerRiderRoutes(app, db, config, geo, bus, dispatch, limiter);
  registerPaymentRoutes(app, db, config, bus);
  registerSupportRoutes(app, db, config, geo, limiter);
  registerEvalRoutes(app, db, config, geo);

  const timers: NodeJS.Timeout[] = [];

  const startBackgroundTasks = () => {
    // 1. Batched flush of high-frequency location writes to SQLite every 1s
    const flushTimer = setInterval(() => {
      try {
        geo.flushDirty();
      } catch (err) {
        app.log.error({ err }, "Failed to flush dirty rider locations");
      }
    }, 1000);
    flushTimer.unref();
    timers.push(flushTimer);

    // 2. Rider 60s offline sweeper + offer expiry safety net every 5s
    const sweepTimer = setInterval(() => {
      try {
        const offlineIds = geo.sweepOffline();
        for (const riderId of offlineIds) {
          dispatch.handleRiderOffline(riderId);
        }
        dispatch.sweepExpiredOffers();
      } catch (err) {
        app.log.error({ err }, "Background sweeper failed");
      }
    }, 5000);
    sweepTimer.unref();
    timers.push(sweepTimer);
  };

  const closeAll = async () => {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    dispatch.shutdown();
    try {
      geo.flushDirty();
    } catch {
      // ignore on close
    }
    await app.close();
    db.close();
  };

  return { app, db, config, geo, bus, dispatch, limiter, startBackgroundTasks, closeAll };
}

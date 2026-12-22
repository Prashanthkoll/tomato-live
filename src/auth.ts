import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import type { UserRole } from "./db.js";
import { AppError } from "./errors.js";

export interface AuthClaims {
  sub: string;
  role: UserRole;
  actorId: string; // user id for customer/admin, restaurant id for restaurant, rider id for rider
  name?: string;
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthClaims;
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, originalHex] = stored.split(":");
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, "hex");
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function signToken(config: AppConfig, claims: AuthClaims): string {
  return jwt.sign(claims, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn as jwt.SignOptions["expiresIn"],
  });
}

export function verifyToken(config: AppConfig, token: string): AuthClaims {
  try {
    const decoded = jwt.verify(token, config.jwtSecret) as AuthClaims;
    if (!decoded || !decoded.sub || !decoded.role) {
      throw new AppError(401, "INVALID_TOKEN", "Invalid authentication token");
    }
    return {
      sub: decoded.sub,
      role: decoded.role,
      actorId: decoded.actorId ?? decoded.sub,
      name: decoded.name,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, "INVALID_TOKEN", "Authentication token is invalid or expired");
  }
}

export function extractBearerToken(request: FastifyRequest, allowQueryToken = false): string {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  if (allowQueryToken) {
    const query = request.query as { token?: string } | undefined;
    if (query?.token && typeof query.token === "string") {
      return query.token;
    }
  }

  throw new AppError(401, "UNAUTHORIZED", "Missing Bearer authentication token");
}

export function makeAuthGuard(config: AppConfig, options?: { roles?: UserRole[]; allowQueryToken?: boolean }) {
  return async (request: FastifyRequest) => {
    const token = extractBearerToken(request, options?.allowQueryToken ?? false);
    const claims = verifyToken(config, token);
    if (options?.roles && !options.roles.includes(claims.role)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        `Role '${claims.role}' is not permitted to perform this action`,
      );
    }
    request.auth = claims;
  };
}

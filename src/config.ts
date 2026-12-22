import "dotenv/config";

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  dbPath: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  paymentWebhookSecret: string;
  paymentWebhookMaxSkewSec: number;
  enableEvalHooks: boolean;
  riderOfflineAfterMs: number;
  offerTimeoutMs: number;
  dispatchBaseRadiusKm: number;
  dispatchSurgeRadiusKm: number;
  dispatchMaxCandidates: number;
  batchMaxPickupDetourKm: number;
  batchMaxDropoffDetourKm: number;
  geminiApiKey: string;
  geminiModel: string;
  rateLimitEnabled: boolean;
}

function toBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function toNum(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): AppConfig {
  return {
    port: toNum(process.env.PORT, 3000),
    host: process.env.HOST ?? "0.0.0.0",
    nodeEnv: process.env.NODE_ENV ?? "development",
    dbPath: process.env.DB_PATH ?? "./data/tomato.db",
    jwtSecret: process.env.JWT_SECRET ?? "tomato_live_dev_jwt_secret_change_in_prod",
    jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test",
    paymentWebhookMaxSkewSec: toNum(process.env.PAYMENT_WEBHOOK_MAX_SKEW_SEC, 300),
    enableEvalHooks: toBool(process.env.ENABLE_EVAL_HOOKS, true),
    riderOfflineAfterMs: toNum(process.env.RIDER_OFFLINE_AFTER_SEC, 60) * 1000,
    offerTimeoutMs: toNum(process.env.OFFER_TIMEOUT_SEC, 30) * 1000,
    dispatchBaseRadiusKm: toNum(process.env.DISPATCH_BASE_RADIUS_KM, 5),
    dispatchSurgeRadiusKm: toNum(process.env.DISPATCH_SURGE_RADIUS_KM, 10),
    dispatchMaxCandidates: toNum(process.env.DISPATCH_MAX_CANDIDATES, 25),
    batchMaxPickupDetourKm: toNum(process.env.BATCH_MAX_PICKUP_DETOUR_KM, 2.5),
    batchMaxDropoffDetourKm: toNum(process.env.BATCH_MAX_DROPOFF_DETOUR_KM, 3.5),
    geminiApiKey: process.env.GEMINI_API_KEY ?? "",
    geminiModel: process.env.GEMINI_MODEL ?? "gemini-2.5-flash",
    rateLimitEnabled: toBool(process.env.RATE_LIMIT_ENABLED, true),
  };
}

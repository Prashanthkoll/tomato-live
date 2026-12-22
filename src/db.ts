import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type Db = Database.Database;

export function openDatabase(dbPath: string): Db {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  migrate(db);
  return db;
}

function migrate(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('customer', 'restaurant', 'rider', 'admin')),
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      avg_prep_sec INTEGER NOT NULL DEFAULT 600,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS riders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      capacity INTEGER NOT NULL DEFAULT 2 CHECK(capacity >= 1 AND capacity <= 5),
      active_orders INTEGER NOT NULL DEFAULT 0 CHECK(active_orders >= 0),
      status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK(status IN ('ONLINE', 'OFFLINE')),
      lat REAL,
      lng REAL,
      heading REAL,
      speed_mps REAL,
      last_seen_at INTEGER,
      created_at INTEGER NOT NULL,
      CHECK(active_orders <= capacity)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      request_hash TEXT,
      customer_id TEXT NOT NULL REFERENCES users(id),
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      assigned_rider_id TEXT REFERENCES riders(id),
      status TEXT NOT NULL CHECK(status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
      payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
      items_json TEXT NOT NULL,
      subtotal REAL NOT NULL,
      delivery_fee REAL NOT NULL,
      surge_multiplier REAL NOT NULL DEFAULT 1.0,
      total REAL NOT NULL,
      dropoff_lat REAL NOT NULL,
      dropoff_lng REAL NOT NULL,
      is_batched INTEGER NOT NULL DEFAULT 0,
      eta_seconds INTEGER,
      eta_at INTEGER,
      delay_reason TEXT,
      delay_detail TEXT,
      promised_at INTEGER,
      placed_at INTEGER NOT NULL,
      accepted_at INTEGER,
      ready_at INTEGER,
      picked_up_at INTEGER,
      delivered_at INTEGER,
      cancelled_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(assigned_rider_id, status);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);

    CREATE TABLE IF NOT EXISTS order_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      actor_id TEXT,
      actor_role TEXT,
      payload_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, created_at);

    CREATE TABLE IF NOT EXISTS dispatch_offers (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
      distance_km REAL NOT NULL,
      is_batched INTEGER NOT NULL DEFAULT 0,
      surge_multiplier REAL NOT NULL DEFAULT 1.0,
      estimated_payout REAL NOT NULL DEFAULT 0,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      offered_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      responded_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers(rider_id, status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_offers_order_status ON dispatch_offers(order_id, status);

    -- Enforce at most ONE active ACCEPTED offer per order at the database level
    CREATE UNIQUE INDEX IF NOT EXISTS uq_offers_one_accepted_per_order
      ON dispatch_offers(order_id) WHERE status = 'ACCEPTED';

    -- Enforce at most ONE active PENDING offer per (order, rider)
    CREATE UNIQUE INDEX IF NOT EXISTS uq_offers_one_pending_per_order_rider
      ON dispatch_offers(order_id, rider_id) WHERE status = 'PENDING';

    CREATE TABLE IF NOT EXISTS webhook_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      order_id TEXT,
      payload_json TEXT NOT NULL,
      processed_at INTEGER NOT NULL
    );
  `);
}

export interface OrderRow {
  id: string;
  idempotency_key: string | null;
  request_hash: string | null;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: "PENDING" | "SUCCEEDED" | "FAILED";
  items_json: string;
  subtotal: number;
  delivery_fee: number;
  surge_multiplier: number;
  total: number;
  dropoff_lat: number;
  dropoff_lng: number;
  is_batched: number;
  eta_seconds: number | null;
  eta_at: number | null;
  delay_reason: string | null;
  delay_detail: string | null;
  promised_at: number | null;
  placed_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "READY"
  | "PICKED_UP"
  | "DELIVERED"
  | "CANCELLED";

export type UserRole = "customer" | "restaurant" | "rider" | "admin";

export interface RiderRow {
  id: string;
  user_id: string;
  name: string;
  capacity: number;
  active_orders: number;
  status: "ONLINE" | "OFFLINE";
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_mps: number | null;
  last_seen_at: number | null;
  created_at: number;
}

export interface RestaurantRow {
  id: string;
  owner_user_id: string;
  name: string;
  lat: number;
  lng: number;
  avg_prep_sec: number;
  created_at: number;
}

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: "PENDING" | "ACCEPTED" | "REJECTED" | "EXPIRED" | "CANCELLED";
  distance_km: number;
  is_batched: number;
  surge_multiplier: number;
  estimated_payout: number;
  attempt_number: number;
  offered_at: number;
  expires_at: number;
  responded_at: number | null;
}

export function serializeOrder(db: Db, row: OrderRow) {
  const restaurant = db
    .prepare("SELECT id, name, lat, lng, avg_prep_sec FROM restaurants WHERE id = ?")
    .get(row.restaurant_id) as Pick<RestaurantRow, "id" | "name" | "lat" | "lng" | "avg_prep_sec"> | undefined;

  const events = db
    .prepare(
      "SELECT id, type, from_status, to_status, actor_id, actor_role, payload_json, created_at FROM order_events WHERE order_id = ? ORDER BY created_at ASC, id ASC",
    )
    .all(row.id) as Array<{
    id: number;
    type: string;
    from_status: string | null;
    to_status: string | null;
    actor_id: string | null;
    actor_role: string | null;
    payload_json: string | null;
    created_at: number;
  }>;

  return {
    id: row.id,
    status: row.status,
    total: Number(row.total.toFixed(2)),
    subtotal: Number(row.subtotal.toFixed(2)),
    delivery_fee: Number(row.delivery_fee.toFixed(2)),
    surge_multiplier: Number(row.surge_multiplier.toFixed(2)),
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    restaurant: restaurant ?? null,
    assigned_rider_id: row.assigned_rider_id,
    is_batched: Boolean(row.is_batched),
    items: JSON.parse(row.items_json),
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    eta_seconds: row.eta_seconds,
    eta_at: row.eta_at ? new Date(row.eta_at).toISOString() : null,
    delay_reason: row.delay_reason,
    delay_detail: row.delay_detail,
    promised_at: row.promised_at ? new Date(row.promised_at).toISOString() : null,
    placed_at: new Date(row.placed_at).toISOString(),
    accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
    ready_at: row.ready_at ? new Date(row.ready_at).toISOString() : null,
    picked_up_at: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
    delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    cancelled_at: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    updated_at: new Date(row.updated_at).toISOString(),
    timeline: events.map((e) => ({
      id: e.id,
      type: e.type,
      from_status: e.from_status,
      to_status: e.to_status,
      actor_id: e.actor_id,
      actor_role: e.actor_role,
      payload: e.payload_json ? JSON.parse(e.payload_json) : null,
      created_at: new Date(e.created_at).toISOString(),
    })),
  };
}

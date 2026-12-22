import type { Db } from "./db.js";

export interface RiderLocationEntry {
  riderId: string;
  lat: number;
  lng: number;
  heading: number | null;
  speedMps: number | null;
  lastSeenAt: number;
  online: boolean;
  dirty: boolean; // needs flush to SQLite
}

export interface NearbyRider {
  riderId: string;
  lat: number;
  lng: number;
  distanceKm: number;
  speedMps: number | null;
  lastSeenAt: number;
}

const EARTH_RADIUS_KM = 6371;
// ~0.01 deg ≈ 1.11 km at equator. Fast O(1) cell lookup for city-scale dispatch.
const CELL_SIZE_DEG = 0.01;
const DEFAULT_CITY_SPEED_KMH = 22;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function cellKey(lat: number, lng: number): string {
  const latIdx = Math.floor(lat / CELL_SIZE_DEG);
  const lngIdx = Math.floor(lng / CELL_SIZE_DEG);
  return `${latIdx}:${lngIdx}`;
}

export function computeEtaSeconds(
  distanceKm: number,
  options?: { speedMps?: number | null; prepRemainingSec?: number; surgeMultiplier?: number },
): number {
  const measuredKmh =
    options?.speedMps && options.speedMps > 1.5 ? Math.min(options.speedMps * 3.6, 55) : null;
  const surgeFactor = Math.max(options?.surgeMultiplier ?? 1, 1);
  // Slight slowdown under heavy surge/traffic
  const effectiveSpeedKmh = (measuredKmh ?? DEFAULT_CITY_SPEED_KMH) / (1 + (surgeFactor - 1) * 0.25);
  const travelSec = (distanceKm / Math.max(effectiveSpeedKmh, 8)) * 3600;
  // Minimum 30s buffer + prep time if not yet picked up
  return Math.max(30, Math.round(travelSec + (options?.prepRemainingSec ?? 0)));
}

/**
 * In-memory spatial grid index (Redis GEO equivalent for single-node deploy).
 * - O(1) location ingestion (batches dirty writes to SQLite periodically)
 * - Fast radius search via surrounding grid cells
 * - 60s silence offline sweeper
 */
export class GeoStore {
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly riderCell = new Map<string, string>();
  private readonly cells = new Map<string, Set<string>>();

  constructor(
    private readonly db: Db,
    private readonly offlineAfterMs: number,
  ) {}

  /** Warm cache from SQLite on server startup */
  hydrateFromDb(now = Date.now()): number {
    const rows = this.db
      .prepare(
        "SELECT id, lat, lng, heading, speed_mps, last_seen_at, status FROM riders WHERE lat IS NOT NULL AND lng IS NOT NULL",
      )
      .all() as Array<{
      id: string;
      lat: number;
      lng: number;
      heading: number | null;
      speed_mps: number | null;
      last_seen_at: number | null;
      status: "ONLINE" | "OFFLINE";
    }>;

    let onlineCount = 0;
    for (const r of rows) {
      const seen = r.last_seen_at ?? 0;
      const isOnline = r.status === "ONLINE" && now - seen <= this.offlineAfterMs;
      const entry: RiderLocationEntry = {
        riderId: r.id,
        lat: r.lat,
        lng: r.lng,
        heading: r.heading,
        speedMps: r.speed_mps,
        lastSeenAt: seen,
        online: isOnline,
        dirty: false,
      };
      this.riders.set(r.id, entry);
      if (isOnline) {
        this.indexRider(r.id, r.lat, r.lng);
        onlineCount++;
      }
    }
    return onlineCount;
  }

  private indexRider(riderId: string, lat: number, lng: number): void {
    const nextCell = cellKey(lat, lng);
    const prevCell = this.riderCell.get(riderId);
    if (prevCell === nextCell) return;

    if (prevCell) {
      const bucket = this.cells.get(prevCell);
      if (bucket) {
        bucket.delete(riderId);
        if (bucket.size === 0) this.cells.delete(prevCell);
      }
    }

    let bucket = this.cells.get(nextCell);
    if (!bucket) {
      bucket = new Set();
      this.cells.set(nextCell, bucket);
    }
    bucket.add(riderId);
    this.riderCell.set(riderId, nextCell);
  }

  private removeFromIndex(riderId: string): void {
    const prevCell = this.riderCell.get(riderId);
    if (!prevCell) return;
    const bucket = this.cells.get(prevCell);
    if (bucket) {
      bucket.delete(riderId);
      if (bucket.size === 0) this.cells.delete(prevCell);
    }
    this.riderCell.delete(riderId);
  }

  updateLocation(
    riderId: string,
    lat: number,
    lng: number,
    options?: { heading?: number | null; speedMps?: number | null; timestamp?: number; flushNow?: boolean },
  ): RiderLocationEntry {
    const now = options?.timestamp ?? Date.now();
    const existing = this.riders.get(riderId);
    const wasOffline = !existing || !existing.online;

    const entry: RiderLocationEntry = {
      riderId,
      lat,
      lng,
      heading: options?.heading ?? existing?.heading ?? null,
      speedMps: options?.speedMps ?? existing?.speedMps ?? null,
      lastSeenAt: now,
      online: true,
      dirty: true,
    };

    this.riders.set(riderId, entry);
    this.indexRider(riderId, lat, lng);

    if (options?.flushNow || wasOffline) {
      this.persistEntry(entry);
    }

    return entry;
  }

  private persistEntry(entry: RiderLocationEntry): void {
    this.db
      .prepare(
        "UPDATE riders SET lat = ?, lng = ?, heading = ?, speed_mps = ?, last_seen_at = ?, status = ? WHERE id = ?",
      )
      .run(
        entry.lat,
        entry.lng,
        entry.heading,
        entry.speedMps,
        entry.lastSeenAt,
        entry.online ? "ONLINE" : "OFFLINE",
        entry.riderId,
      );
    entry.dirty = false;
  }

  /** Batched flush of high-frequency location writes to SQLite in a single transaction */
  flushDirty(): number {
    const dirtyEntries: RiderLocationEntry[] = [];
    for (const entry of this.riders.values()) {
      if (entry.dirty) dirtyEntries.push(entry);
    }
    if (dirtyEntries.length === 0) return 0;

    const stmt = this.db.prepare(
      "UPDATE riders SET lat = ?, lng = ?, heading = ?, speed_mps = ?, last_seen_at = ?, status = ? WHERE id = ?",
    );
    const tx = this.db.transaction((rows: RiderLocationEntry[]) => {
      for (const e of rows) {
        stmt.run(e.lat, e.lng, e.heading, e.speedMps, e.lastSeenAt, e.online ? "ONLINE" : "OFFLINE", e.riderId);
        e.dirty = false;
      }
    });
    tx(dirtyEntries);
    return dirtyEntries.length;
  }

  getRider(riderId: string): RiderLocationEntry | undefined {
    return this.riders.get(riderId);
  }

  findNearby(lat: number, lng: number, radiusKm: number, limit = 50, now = Date.now()): NearbyRider[] {
    const degLatRadius = radiusKm / 111.0;
    const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.15);
    const degLngRadius = radiusKm / (111.0 * cosLat);

    const minLatIdx = Math.floor((lat - degLatRadius) / CELL_SIZE_DEG);
    const maxLatIdx = Math.floor((lat + degLatRadius) / CELL_SIZE_DEG);
    const minLngIdx = Math.floor((lng - degLngRadius) / CELL_SIZE_DEG);
    const maxLngIdx = Math.floor((lng + degLngRadius) / CELL_SIZE_DEG);

    const results: NearbyRider[] = [];

    for (let latIdx = minLatIdx; latIdx <= maxLatIdx; latIdx++) {
      for (let lngIdx = minLngIdx; lngIdx <= maxLngIdx; lngIdx++) {
        const bucket = this.cells.get(`${latIdx}:${lngIdx}`);
        if (!bucket) continue;

        for (const riderId of bucket) {
          const entry = this.riders.get(riderId);
          if (!entry || !entry.online) continue;
          if (now - entry.lastSeenAt > this.offlineAfterMs) continue;

          const distanceKm = haversineKm(lat, lng, entry.lat, entry.lng);
          if (distanceKm <= radiusKm) {
            results.push({
              riderId,
              lat: entry.lat,
              lng: entry.lng,
              distanceKm,
              speedMps: entry.speedMps,
              lastSeenAt: entry.lastSeenAt,
            });
          }
        }
      }
    }

    results.sort((a, b) => a.distanceKm - b.distanceKm);
    return results.slice(0, limit);
  }

  /** Marks riders silent beyond offlineAfterMs as OFFLINE and returns their IDs */
  sweepOffline(now = Date.now()): string[] {
    const wentOffline: string[] = [];
    for (const entry of this.riders.values()) {
      if (entry.online && now - entry.lastSeenAt > this.offlineAfterMs) {
        entry.online = false;
        entry.dirty = true;
        this.removeFromIndex(entry.riderId);
        wentOffline.push(entry.riderId);
      }
    }

    if (wentOffline.length > 0) {
      const stmt = this.db.prepare("UPDATE riders SET status = 'OFFLINE', last_seen_at = ? WHERE id = ?");
      const tx = this.db.transaction((ids: string[]) => {
        for (const id of ids) {
          const e = this.riders.get(id);
          stmt.run(e?.lastSeenAt ?? now, id);
          if (e) e.dirty = false;
        }
      });
      tx(wentOffline);
    }

    return wentOffline;
  }

  markOfflineNow(riderId: string): void {
    const entry = this.riders.get(riderId);
    if (entry) {
      entry.online = false;
      entry.dirty = false;
    }
    this.removeFromIndex(riderId);
    this.db.prepare("UPDATE riders SET status = 'OFFLINE' WHERE id = ?").run(riderId);
  }

  stats(now = Date.now()) {
    let onlineCount = 0;
    let dirtyCount = 0;
    for (const e of this.riders.values()) {
      if (e.online && now - e.lastSeenAt <= this.offlineAfterMs) onlineCount++;
      if (e.dirty) dirtyCount++;
    }
    return {
      trackedRiders: this.riders.size,
      onlineRiders: onlineCount,
      occupiedCells: this.cells.size,
      pendingFlush: dirtyCount,
    };
  }
}

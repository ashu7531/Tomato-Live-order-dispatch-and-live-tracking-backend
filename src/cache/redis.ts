import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import type { AppConfig } from "../config/env.js";

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
}

export interface RiderLocationPayload {
  lat: number;
  lng: number;
  updatedAt: string;
}

export interface RealtimeCache {
  readonly mode: "redis" | "memory";
  updateRiderLocation(
    riderId: string,
    lat: number,
    lng: number,
    ttlSeconds: number
  ): Promise<void>;
  getRiderLocation(riderId: string): Promise<RiderLocationPayload | undefined>;
  findNearbyOnlineRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    limit?: number
  ): Promise<NearbyRider[]>;
  publish(channel: string, payload: unknown): Promise<void>;
  subscribe(
    channel: string,
    handler: (payload: string) => void
  ): Promise<() => Promise<void>>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const RIDERS_GEO_KEY = "riders:geo";
const riderHeartbeatKey = (riderId: string) => `rider:heartbeat:${riderId}`;
const riderMetaKey = (riderId: string) => `rider:meta:${riderId}`;

function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function createRedisCache(redisUrl: string): RealtimeCache {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    ...(redisUrl.startsWith("rediss://") ? { tls: {} } : {}),
  });
  const subClient = client.duplicate();

  // Reference-counted channel listeners so closing one SSE client
  // never unsubscribes other clients watching the same order.
  const channelListeners = new Map<string, Set<(payload: string) => void>>();
  subClient.on("message", (ch: string, message: string) => {
    const listeners = channelListeners.get(ch);
    if (!listeners) return;
    for (const fn of listeners) {
      fn(message);
    }
  });

  return {
    mode: "redis",

    async updateRiderLocation(riderId, lat, lng, ttlSeconds) {
      const updatedAt = new Date().toISOString();
      const pipeline = client.pipeline();
      // Redis GEO expects (longitude, latitude)
      pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
      // TTL heartbeat key enforces the 60s silent -> offline rule cleanly
      pipeline.set(riderHeartbeatKey(riderId), "1", "EX", ttlSeconds);
      pipeline.set(
        riderMetaKey(riderId),
        JSON.stringify({ lat, lng, updatedAt }),
        "EX",
        ttlSeconds
      );
      await pipeline.exec();
    },

    async getRiderLocation(riderId) {
      const raw = await client.get(riderMetaKey(riderId));
      if (!raw) return undefined;
      return JSON.parse(raw) as RiderLocationPayload;
    },

    async findNearbyOnlineRiders(lat, lng, radiusKm, limit = 25) {
      const raw = (await client.call(
        "GEOSEARCH",
        RIDERS_GEO_KEY,
        "FROMLONLAT",
        String(lng),
        String(lat),
        "BYRADIUS",
        String(radiusKm),
        "km",
        "ASC",
        "WITHDIST",
        "WITHCOORD",
        "COUNT",
        String(limit * 2)
      )) as Array<[string, string, [string, string]]>;

      if (!raw || raw.length === 0) return [];

      // Filter out riders whose 60s heartbeat TTL has expired
      const heartbeatKeys = raw.map(([riderId]) => riderHeartbeatKey(riderId));
      const heartbeats = await client.mget(...heartbeatKeys);

      const online: NearbyRider[] = [];
      for (let i = 0; i < raw.length; i++) {
        if (!heartbeats[i]) continue;
        const [riderId, distStr, [rLngStr, rLatStr]] = raw[i];
        online.push({
          riderId,
          distanceKm: Number(distStr),
          lat: Number(rLatStr),
          lng: Number(rLngStr),
        });
        if (online.length >= limit) break;
      }
      return online;
    },

    async publish(channel, payload) {
      await client.publish(channel, JSON.stringify(payload));
    },

    async subscribe(channel, handler) {
      let listeners = channelListeners.get(channel);
      const isFirst = !listeners || listeners.size === 0;
      if (!listeners) {
        listeners = new Set();
        channelListeners.set(channel, listeners);
      }
      listeners.add(handler);
      if (isFirst) {
        await subClient.subscribe(channel);
      }
      return async () => {
        const current = channelListeners.get(channel);
        if (!current) return;
        current.delete(handler);
        if (current.size === 0) {
          channelListeners.delete(channel);
          await subClient.unsubscribe(channel);
        }
      };
    },

    async ping() {
      try {
        const res = await client.ping();
        return res === "PONG";
      } catch {
        return false;
      }
    },

    async close() {
      await Promise.allSettled([subClient.quit(), client.quit()]);
    },
  };
}

function createInMemoryCache(): RealtimeCache {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  const riders = new Map<
    string,
    { lat: number; lng: number; updatedAt: string; expiresAtMs: number }
  >();

  return {
    mode: "memory",

    async updateRiderLocation(riderId, lat, lng, ttlSeconds) {
      riders.set(riderId, {
        lat,
        lng,
        updatedAt: new Date().toISOString(),
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      });
    },

    async getRiderLocation(riderId) {
      const entry = riders.get(riderId);
      if (!entry || entry.expiresAtMs <= Date.now()) {
        riders.delete(riderId);
        return undefined;
      }
      return { lat: entry.lat, lng: entry.lng, updatedAt: entry.updatedAt };
    },

    async findNearbyOnlineRiders(lat, lng, radiusKm, limit = 25) {
      const now = Date.now();
      const results: NearbyRider[] = [];
      for (const [riderId, entry] of riders.entries()) {
        if (entry.expiresAtMs <= now) {
          riders.delete(riderId);
          continue;
        }
        const distanceKm = haversineKm(lat, lng, entry.lat, entry.lng);
        if (distanceKm <= radiusKm) {
          results.push({ riderId, distanceKm, lat: entry.lat, lng: entry.lng });
        }
      }
      results.sort((a, b) => a.distanceKm - b.distanceKm);
      return results.slice(0, limit);
    },

    async publish(channel, payload) {
      emitter.emit(channel, JSON.stringify(payload));
    },

    async subscribe(channel, handler) {
      emitter.on(channel, handler);
      return async () => {
        emitter.off(channel, handler);
      };
    },

    async ping() {
      return true;
    },

    async close() {
      emitter.removeAllListeners();
      riders.clear();
    },
  };
}

/**
 * Uses real Redis (GEO + TTL + Pub/Sub) when REDIS_URL is set.
 * Falls back to an in-memory adapter for zero-daemon local unit tests.
 */
export function createRealtimeCache(config: AppConfig): RealtimeCache {
  if (config.REDIS_URL) {
    return createRedisCache(config.REDIS_URL);
  }
  return createInMemoryCache();
}

import { haversineKm } from "../tracking/eta.js";

export const BATCH_PICKUP_RADIUS_KM = 1.0;
export const BATCH_DROPOFF_RADIUS_KM = 2.5;
const BATCH_BONUS_KM = 1.2;
const OPPOSITE_ROUTE_PENALTY_KM = 1.5;

export interface ActiveOrderLocation {
  order_id: string;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

export interface TargetOrderLocation {
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
}

export interface CandidateScore {
  riderId: string;
  distanceKm: number;
  effectiveScore: number;
  batchCompatible: boolean;
  activeOrdersCount: number;
  surgeMultiplier: number;
  reason: string;
}

/**
 * Surge-aware demand/supply multiplier inside a city dispatch zone.
 * Higher ratio of waiting READY orders to available riders increases the multiplier.
 */
export function computeSurgeMultiplier(
  readyUnassignedOrders: number,
  availableOnlineRiders: number
): { ratio: number; multiplier: number; level: "normal" | "moderate" | "high" | "peak" } {
  if (readyUnassignedOrders <= 0) {
    return { ratio: 0, multiplier: 1.0, level: "normal" };
  }
  if (availableOnlineRiders <= 0) {
    return { ratio: readyUnassignedOrders, multiplier: 2.0, level: "peak" };
  }

  const ratio = Number((readyUnassignedOrders / availableOnlineRiders).toFixed(2));
  if (ratio > 3.0) return { ratio, multiplier: 2.0, level: "peak" };
  if (ratio > 2.0) return { ratio, multiplier: 1.5, level: "high" };
  if (ratio > 1.0) return { ratio, multiplier: 1.25, level: "moderate" };
  return { ratio, multiplier: 1.0, level: "normal" };
}

/**
 * Scores an eligible rider for an order:
 * - Lower `effectiveScore` is better.
 * - Batching bonus: a rider already carrying 1 order from a nearby restaurant (<= 1 km)
 *   heading toward a nearby drop-off (<= 2.5 km) gets prioritized to batch 2 orders on 1 route.
 * - Opposite-route penalty: a busy rider heading elsewhere yields to closer idle riders.
 * - Surge balancing: during surge, slightly prefers less-loaded riders when not batch-matched.
 */
export function scoreRiderCandidate(input: {
  riderId: string;
  distanceKm: number;
  activeOrdersCount: number;
  activeOrders: ActiveOrderLocation[];
  targetOrder: TargetOrderLocation;
  surgeMultiplier: number;
}): CandidateScore {
  const {
    riderId,
    distanceKm,
    activeOrdersCount,
    activeOrders,
    targetOrder,
    surgeMultiplier,
  } = input;

  let effectiveScore = distanceKm;
  let batchCompatible = false;
  let reason = "nearest_idle";

  if (activeOrdersCount > 0 && activeOrders.length > 0) {
    batchCompatible = activeOrders.some((existing) => {
      const pickupGapKm = haversineKm(
        existing.restaurant_lat,
        existing.restaurant_lng,
        targetOrder.restaurant_lat,
        targetOrder.restaurant_lng
      );
      const dropoffGapKm = haversineKm(
        existing.delivery_lat,
        existing.delivery_lng,
        targetOrder.delivery_lat,
        targetOrder.delivery_lng
      );
      return (
        pickupGapKm <= BATCH_PICKUP_RADIUS_KM &&
        dropoffGapKm <= BATCH_DROPOFF_RADIUS_KM
      );
    });

    if (batchCompatible) {
      effectiveScore = Math.max(0, distanceKm - BATCH_BONUS_KM);
      reason = "route_batch_match";
    } else {
      // Penalize pulling a busy rider onto an unrelated route
      const surgeLoadPenalty = surgeMultiplier > 1.0 ? 0.5 * surgeMultiplier : 0;
      effectiveScore = distanceKm + OPPOSITE_ROUTE_PENALTY_KM + surgeLoadPenalty;
      reason = "busy_non_matching_route";
    }
  }

  return {
    riderId,
    distanceKm: Number(distanceKm.toFixed(3)),
    effectiveScore: Number(effectiveScore.toFixed(3)),
    batchCompatible,
    activeOrdersCount,
    surgeMultiplier,
    reason,
  };
}

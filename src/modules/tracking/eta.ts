import type { OrderStatus } from "../../types/domain.js";

const EARTH_RADIUS_KM = 6371;
const CITY_ROAD_FACTOR = 1.3;
const AVG_RIDER_SPEED_KMH = 22; // realistic urban scooter speed (~2.73 min/km)
const MINUTES_PER_KM = (60 / AVG_RIDER_SPEED_KMH) * CITY_ROAD_FACTOR;

const PREP_BUFFER_PLACED_MIN = 14;
const PREP_BUFFER_ACCEPTED_MIN = 10;
const DISPATCH_WAIT_BUFFER_MIN = 4;
const PICKUP_HANDOFF_BUFFER_MIN = 2;

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export interface EtaInput {
  status: OrderStatus;
  restaurant: { lat: number; lng: number };
  delivery: { lat: number; lng: number };
  riderLocation: { lat: number; lng: number } | null;
}

export interface EtaResult {
  eta_minutes: number;
  distance_km: number;
  basis: string;
}

/**
 * Estimates remaining delivery time in minutes based on real order status
 * and live rider coordinates.
 */
export function estimateEta(input: EtaInput): EtaResult {
  const { status, restaurant, delivery, riderLocation } = input;

  if (status === "DELIVERED" || status === "CANCELLED") {
    return {
      eta_minutes: 0,
      distance_km: 0,
      basis: status === "DELIVERED" ? "order_delivered" : "order_cancelled",
    };
  }

  const restaurantToCustomerKm = haversineKm(
    restaurant.lat,
    restaurant.lng,
    delivery.lat,
    delivery.lng
  );

  if (status === "PICKED_UP") {
    const remainingKm = riderLocation
      ? haversineKm(riderLocation.lat, riderLocation.lng, delivery.lat, delivery.lng)
      : restaurantToCustomerKm;
    const eta = Math.max(1, Math.ceil(remainingKm * MINUTES_PER_KM));
    return {
      eta_minutes: eta,
      distance_km: Number(remainingKm.toFixed(3)),
      basis: riderLocation ? "rider_to_customer" : "restaurant_to_customer",
    };
  }

  if (status === "READY") {
    if (riderLocation) {
      const riderToRestaurantKm = haversineKm(
        riderLocation.lat,
        riderLocation.lng,
        restaurant.lat,
        restaurant.lng
      );
      const totalKm = riderToRestaurantKm + restaurantToCustomerKm;
      const eta = Math.max(
        1,
        Math.ceil(totalKm * MINUTES_PER_KM + PICKUP_HANDOFF_BUFFER_MIN)
      );
      return {
        eta_minutes: eta,
        distance_km: Number(totalKm.toFixed(3)),
        basis: "rider_to_restaurant_to_customer",
      };
    }

    const eta = Math.max(
      1,
      Math.ceil(restaurantToCustomerKm * MINUTES_PER_KM + DISPATCH_WAIT_BUFFER_MIN)
    );
    return {
      eta_minutes: eta,
      distance_km: Number(restaurantToCustomerKm.toFixed(3)),
      basis: "awaiting_rider_plus_delivery",
    };
  }

  if (status === "ACCEPTED") {
    const eta = Math.max(
      1,
      Math.ceil(restaurantToCustomerKm * MINUTES_PER_KM + PREP_BUFFER_ACCEPTED_MIN)
    );
    return {
      eta_minutes: eta,
      distance_km: Number(restaurantToCustomerKm.toFixed(3)),
      basis: "kitchen_prep_plus_delivery",
    };
  }

  // PLACED
  const eta = Math.max(
    1,
    Math.ceil(restaurantToCustomerKm * MINUTES_PER_KM + PREP_BUFFER_PLACED_MIN)
  );
  return {
    eta_minutes: eta,
    distance_km: Number(restaurantToCustomerKm.toFixed(3)),
    basis: "confirmation_prep_plus_delivery",
  };
}

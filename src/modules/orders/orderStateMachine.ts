import type { OrderStatus, Role } from "../../types/domain.js";
import { AppError } from "../../utils/errors.js";

/**
 * Legal order lifecycle transitions (M2).
 * Any transition not listed here is strictly rejected with 409.
 */
export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

export function assertLegalTransition(
  from: OrderStatus,
  to: OrderStatus
): void {
  const allowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw AppError.conflict(
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed },
      "INVALID_STATE_TRANSITION"
    );
  }
}

export function assertRoleCanTransition(
  role: Role,
  to: OrderStatus
): void {
  if (role === "admin") return;

  switch (to) {
    case "ACCEPTED":
    case "READY":
      if (role !== "restaurant") {
        throw AppError.forbidden(
          `Only a restaurant or admin can mark an order as ${to}`
        );
      }
      return;
    case "PICKED_UP":
    case "DELIVERED":
      if (role !== "rider") {
        throw AppError.forbidden(
          `Only a rider or admin can mark an order as ${to}`
        );
      }
      return;
    case "CANCELLED":
      if (role !== "customer" && role !== "restaurant") {
        throw AppError.forbidden(
          "Only a customer, restaurant, or admin can cancel an order"
        );
      }
      return;
    default:
      throw AppError.forbidden(`Role '${role}' cannot set status to ${to}`);
  }
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  total: number;
  currency: string;
  items_json: string;
  delivery_lat: number;
  delivery_lng: number;
  payment_status: "PENDING" | "SUCCEEDED" | "FAILED";
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderEventRow {
  id: string;
  order_id: string;
  from_status: string | null;
  to_status: string;
  actor_id: string | null;
  actor_role: string | null;
  note: string | null;
  created_at: string;
}

/**
 * Formats an order row for API responses.
 * Always guarantees `id`, `status`, and `total` (SPEC.md contract).
 */
export function formatOrder(row: OrderRow, events?: OrderEventRow[]) {
  let items: unknown = [];
  try {
    items = JSON.parse(row.items_json);
  } catch {
    items = [];
  }

  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    currency: row.currency,
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items,
    delivery: {
      lat: Number(row.delivery_lat),
      lng: Number(row.delivery_lng),
    },
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(events ? { events } : {}),
  };
}

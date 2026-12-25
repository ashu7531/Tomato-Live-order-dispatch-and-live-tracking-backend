import type { RealtimeCache } from "../../cache/redis.js";
import type { AppDatabase } from "../../db/database.js";
import type { OrderStatus } from "../../types/domain.js";
import { estimateEta, type EtaResult } from "../tracking/eta.js";

export type DelayReasonCode =
  | "ON_TIME"
  | "COMPLETED"
  | "CANCELLED"
  | "PAYMENT_PENDING"
  | "PAYMENT_FAILED"
  | "RESTAURANT_ACCEPT_DELAY"
  | "KITCHEN_PREP_DELAY"
  | "DISPATCH_WAITING_RIDER_ACCEPT"
  | "OFFER_TIMEOUT_RETRY"
  | "NO_RIDER_FOUND"
  | "RIDER_OFFLINE"
  | "TRANSIT_DELAY";

export type DelaySeverity = "none" | "low" | "medium" | "high";

export interface DelayClassification {
  code: DelayReasonCode;
  severity: DelaySeverity;
  summary: string;
  evidence: Record<string, unknown>;
}

export interface OrderStatusToolResult {
  id: string;
  status: OrderStatus;
  payment_status: "PENDING" | "SUCCEEDED" | "FAILED";
  total: number;
  currency: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  created_at: string;
  updated_at: string;
  delivery: { lat: number; lng: number };
  restaurant_location: { lat: number; lng: number };
  restaurant_name: string;
}

export interface OrderTimelineToolResult {
  events: Array<{
    from_status: string | null;
    to_status: string;
    actor_role: string | null;
    note: string | null;
    created_at: string;
  }>;
  elapsed_minutes_total: number;
  elapsed_minutes_in_current_status: number;
}

export interface DispatchInfoToolResult {
  job: {
    status: string;
    attempts: number;
    last_error: string | null;
    updated_at: string;
  } | null;
  offers_summary: {
    total: number;
    pending: number;
    expired: number;
    accepted: number;
    rejected_or_superseded: number;
  };
}

export interface RiderEtaToolResult {
  rider_id: string | null;
  rider_location: { lat: number; lng: number; updated_at: string | null } | null;
  rider_is_online: boolean | null;
  seconds_since_last_ping: number | null;
  eta: EtaResult;
}

export interface ToolCallTrace {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

// Realistic city-delivery SLA thresholds for delay classification (minutes)
const RESTAURANT_ACCEPT_SLA_MIN = 3;
const KITCHEN_PREP_SLA_MIN = 12;
const TRANSIT_SLA_MIN = 20;

interface RawOrderJoinRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: "PENDING" | "SUCCEEDED" | "FAILED";
  total: number;
  currency: string;
  delivery_lat: number;
  delivery_lng: number;
  created_at: string;
  updated_at: string;
  restaurant_lat: number;
  restaurant_lng: number;
  restaurant_name: string;
}

function minutesSince(isoTimestamp: string, nowMs: number): number {
  const parsed = Date.parse(isoTimestamp);
  if (Number.isNaN(parsed)) return 0;
  return Number(Math.max(0, (nowMs - parsed) / 60_000).toFixed(1));
}

export class SupportToolRunner {
  constructor(
    private readonly db: AppDatabase,
    private readonly cache: RealtimeCache,
    private readonly offlineAfterSeconds: number
  ) {}

  async getOrderStatus(orderId: string): Promise<OrderStatusToolResult | undefined> {
    const row = await this.db.queryOne<RawOrderJoinRow>(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status,
              o.payment_status, o.total, o.currency, o.delivery_lat, o.delivery_lng,
              o.created_at, o.updated_at,
              r.lat AS restaurant_lat, r.lng AS restaurant_lng, r.name AS restaurant_name
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId]
    );
    if (!row) return undefined;

    return {
      id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      total: Number(row.total),
      currency: row.currency,
      customer_id: row.customer_id,
      restaurant_id: row.restaurant_id,
      rider_id: row.rider_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      delivery: { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) },
      restaurant_location: {
        lat: Number(row.restaurant_lat),
        lng: Number(row.restaurant_lng),
      },
      restaurant_name: row.restaurant_name,
    };
  }

  async getOrderTimeline(
    order: OrderStatusToolResult,
    nowMs = Date.now()
  ): Promise<OrderTimelineToolResult> {
    const rows = await this.db.query<{
      from_status: string | null;
      to_status: string;
      actor_role: string | null;
      note: string | null;
      created_at: string;
    }>(
      `SELECT from_status, to_status, actor_role, note, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [order.id]
    );

    // Find when the order most recently entered its current status
    const lastStatusEntry = [...rows]
      .reverse()
      .find((e) => e.to_status === order.status);
    const currentStatusSince = lastStatusEntry?.created_at ?? order.updated_at;

    return {
      events: rows,
      elapsed_minutes_total: minutesSince(order.created_at, nowMs),
      elapsed_minutes_in_current_status: minutesSince(currentStatusSince, nowMs),
    };
  }

  async getDispatchInfo(orderId: string): Promise<DispatchInfoToolResult> {
    const job = await this.db.queryOne<{
      status: string;
      attempts: number;
      last_error: string | null;
      updated_at: string;
    }>(
      `SELECT status, attempts, last_error, updated_at
       FROM dispatch_jobs
       WHERE order_id = $1`,
      [orderId]
    );

    const offers = await this.db.query<{ status: string }>(
      "SELECT status FROM dispatch_offers WHERE order_id = $1",
      [orderId]
    );

    const summary = {
      total: offers.length,
      pending: 0,
      expired: 0,
      accepted: 0,
      rejected_or_superseded: 0,
    };

    for (const o of offers) {
      if (o.status === "PENDING") summary.pending++;
      else if (o.status === "EXPIRED") summary.expired++;
      else if (o.status === "ACCEPTED") summary.accepted++;
      else summary.rejected_or_superseded++;
    }

    return {
      job: job
        ? {
            status: job.status,
            attempts: Number(job.attempts),
            last_error: job.last_error,
            updated_at: job.updated_at,
          }
        : null,
      offers_summary: summary,
    };
  }

  async getRiderAndEta(
    order: OrderStatusToolResult,
    nowMs = Date.now()
  ): Promise<RiderEtaToolResult> {
    let riderLocation: RiderEtaToolResult["rider_location"] = null;
    let riderIsOnline: boolean | null = null;
    let secondsSincePing: number | null = null;

    if (order.rider_id) {
      const dbRider = await this.db.queryOne<{
        lat: number | null;
        lng: number | null;
        last_seen_at: string | null;
        is_online: number;
      }>("SELECT lat, lng, last_seen_at, is_online FROM riders WHERE id = $1", [
        order.rider_id,
      ]);

      const cached = await this.cache.getRiderLocation(order.rider_id);
      if (dbRider?.last_seen_at) {
        const lastSeenMs = Date.parse(dbRider.last_seen_at);
        if (!Number.isNaN(lastSeenMs)) {
          secondsSincePing = Math.max(0, Math.round((nowMs - lastSeenMs) / 1000));
        }
      }

      const staleByClock =
        secondsSincePing !== null && secondsSincePing > this.offlineAfterSeconds;

      if (cached && !staleByClock) {
        riderLocation = {
          lat: cached.lat,
          lng: cached.lng,
          updated_at: cached.updatedAt,
        };
        riderIsOnline = true;
      } else if (dbRider && dbRider.lat !== null && dbRider.lng !== null) {
        riderLocation = {
          lat: Number(dbRider.lat),
          lng: Number(dbRider.lng),
          updated_at: dbRider.last_seen_at,
        };
        riderIsOnline = dbRider.is_online === 1 && !staleByClock;
      } else {
        riderIsOnline = false;
      }
    }

    const eta = estimateEta({
      status: order.status,
      restaurant: order.restaurant_location,
      delivery: order.delivery,
      riderLocation: riderLocation
        ? { lat: riderLocation.lat, lng: riderLocation.lng }
        : null,
    });

    return {
      rider_id: order.rider_id,
      rider_location: riderLocation,
      rider_is_online: riderIsOnline,
      seconds_since_last_ping: secondsSincePing,
      eta,
    };
  }

  /**
   * Classifies delay reasons deterministically from real database + Redis evidence
   * for both customer support answers and ops dashboards.
   */
  classifyDelayReason(
    order: OrderStatusToolResult,
    timeline: OrderTimelineToolResult,
    dispatch: DispatchInfoToolResult,
    riderEta: RiderEtaToolResult
  ): DelayClassification {
    const minsInStatus = timeline.elapsed_minutes_in_current_status;

    if (order.status === "DELIVERED") {
      return {
        code: "COMPLETED",
        severity: "none",
        summary: "Order has already been delivered.",
        evidence: { total_elapsed_minutes: timeline.elapsed_minutes_total },
      };
    }

    if (order.status === "CANCELLED") {
      return {
        code: "CANCELLED",
        severity: "none",
        summary: "Order was cancelled.",
        evidence: { status: order.status },
      };
    }

    if (order.payment_status === "FAILED") {
      return {
        code: "PAYMENT_FAILED",
        severity: "high",
        summary: "Payment failed, so the restaurant cannot accept this order.",
        evidence: { payment_status: order.payment_status },
      };
    }

    if (order.status === "PLACED" && order.payment_status !== "SUCCEEDED") {
      return {
        code: "PAYMENT_PENDING",
        severity: "medium",
        summary: "Waiting for payment confirmation before the restaurant can accept the order.",
        evidence: { payment_status: order.payment_status, minutes_in_status: minsInStatus },
      };
    }

    if (order.status === "PLACED" && minsInStatus >= RESTAURANT_ACCEPT_SLA_MIN) {
      return {
        code: "RESTAURANT_ACCEPT_DELAY",
        severity: "medium",
        summary: `Payment succeeded, but the restaurant has not accepted the order after ${minsInStatus} minutes.`,
        evidence: { minutes_in_status: minsInStatus, sla_minutes: RESTAURANT_ACCEPT_SLA_MIN },
      };
    }

    if (order.status === "ACCEPTED" && minsInStatus >= KITCHEN_PREP_SLA_MIN) {
      return {
        code: "KITCHEN_PREP_DELAY",
        severity: "medium",
        summary: `The restaurant has been preparing the order for ${minsInStatus} minutes (above the ${KITCHEN_PREP_SLA_MIN}-minute SLA).`,
        evidence: { minutes_in_status: minsInStatus, sla_minutes: KITCHEN_PREP_SLA_MIN },
      };
    }

    // Rider went offline while assigned to an active order (READY or PICKED_UP)
    if (order.rider_id && riderEta.rider_is_online === false) {
      return {
        code: "RIDER_OFFLINE",
        severity: "high",
        summary: `The assigned rider has not sent a location update recently (${riderEta.seconds_since_last_ping ?? "unknown"}s ago).`,
        evidence: {
          rider_id: order.rider_id,
          seconds_since_last_ping: riderEta.seconds_since_last_ping,
          offline_threshold_seconds: this.offlineAfterSeconds,
        },
      };
    }

    if (order.status === "READY" && !order.rider_id) {
      if (dispatch.offers_summary.expired > 0) {
        return {
          code: "OFFER_TIMEOUT_RETRY",
          severity: "medium",
          summary: `Previous rider offer(s) expired without acceptance (${dispatch.offers_summary.expired} expired); dispatch is re-offering to the next nearest rider.`,
          evidence: {
            expired_offers: dispatch.offers_summary.expired,
            pending_offers: dispatch.offers_summary.pending,
            job_status: dispatch.job?.status ?? null,
          },
        };
      }

      const jobErr = dispatch.job?.last_error ?? "";
      if (
        dispatch.job?.status === "EXHAUSTED" ||
        jobErr.toLowerCase().includes("no eligible rider")
      ) {
        return {
          code: "NO_RIDER_FOUND",
          severity: "high",
          summary: "No eligible online rider is currently available inside the dispatch radius.",
          evidence: {
            job_status: dispatch.job?.status ?? null,
            attempts: dispatch.job?.attempts ?? 0,
            last_error: dispatch.job?.last_error ?? null,
          },
        };
      }

      if (dispatch.offers_summary.pending > 0) {
        return {
          code: "DISPATCH_WAITING_RIDER_ACCEPT",
          severity: "low",
          summary: "The order is ready and an active offer is waiting for a nearby rider to accept.",
          evidence: { pending_offers: dispatch.offers_summary.pending },
        };
      }
    }

    if (order.status === "PICKED_UP" && minsInStatus >= TRANSIT_SLA_MIN) {
      return {
        code: "TRANSIT_DELAY",
        severity: "high",
        summary: `The rider picked up the order ${minsInStatus} minutes ago and is still in transit (above the ${TRANSIT_SLA_MIN}-minute SLA).`,
        evidence: {
          minutes_in_status: minsInStatus,
          sla_minutes: TRANSIT_SLA_MIN,
          eta_minutes: riderEta.eta.eta_minutes,
        },
      };
    }

    return {
      code: "ON_TIME",
      severity: "none",
      summary: "No delay detected — the order is progressing normally.",
      evidence: {
        status: order.status,
        minutes_in_status: minsInStatus,
        eta_minutes: riderEta.eta.eta_minutes,
      },
    };
  }
}

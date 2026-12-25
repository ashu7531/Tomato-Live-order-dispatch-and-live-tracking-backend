import type { RealtimeCache } from "../../cache/redis.js";
import type { AppConfig } from "../../config/env.js";
import type { AppDatabase } from "../../db/database.js";
import type { JwtClaims } from "../../middleware/auth.js";
import { AppError } from "../../utils/errors.js";
import {
  type DelayClassification,
  type DispatchInfoToolResult,
  type OrderStatusToolResult,
  type OrderTimelineToolResult,
  type RiderEtaToolResult,
  SupportToolRunner,
  type ToolCallTrace,
} from "./supportTools.js";

export interface SupportAskResponse {
  order_id: string;
  answer: string;
  order_status: string;
  payment_status: string;
  eta_minutes: number;
  distance_km: number;
  delay_reason: DelayClassification;
  tool_calls: ToolCallTrace[];
  grounded: true;
  responder: "gemini-tools" | "openai-tools" | "deterministic-tools";
}

function buildDeterministicAnswer(
  question: string,
  order: OrderStatusToolResult,
  timeline: OrderTimelineToolResult,
  dispatch: DispatchInfoToolResult,
  riderEta: RiderEtaToolResult,
  delay: DelayClassification
): string {
  const lowerQ = question.toLowerCase();
  const asksWhyLate =
    lowerQ.includes("late") ||
    lowerQ.includes("delay") ||
    lowerQ.includes("why") ||
    lowerQ.includes("slow") ||
    lowerQ.includes("stuck");

  let statusLine: string;
  switch (order.status) {
    case "PLACED":
      statusLine =
        order.payment_status === "SUCCEEDED"
          ? `Your order ${order.id} is currently PLACED (payment confirmed) and waiting for ${order.restaurant_name} to accept it.`
          : `Your order ${order.id} is currently PLACED with payment status ${order.payment_status}.`;
      break;
    case "ACCEPTED":
      statusLine = `Your order ${order.id} has been ACCEPTED and is being prepared by ${order.restaurant_name}.`;
      break;
    case "READY":
      statusLine = order.rider_id
        ? `Your order ${order.id} is READY and assigned to rider ${order.rider_id} for pickup.`
        : `Your order ${order.id} is READY and dispatch is finding a nearby rider (${dispatch.offers_summary.pending} active offer(s), ${dispatch.offers_summary.expired} expired).`;
      break;
    case "PICKED_UP":
      statusLine = riderEta.rider_location
        ? `Your order ${order.id} is PICKED_UP and on the way with rider ${order.rider_id} (last seen at ${riderEta.rider_location.lat.toFixed(4)}, ${riderEta.rider_location.lng.toFixed(4)}).`
        : `Your order ${order.id} is PICKED_UP and on the way with rider ${order.rider_id}.`;
      break;
    case "DELIVERED":
      statusLine = `Your order ${order.id} has been DELIVERED.`;
      break;
    case "CANCELLED":
      statusLine = `Your order ${order.id} is CANCELLED.`;
      break;
  }

  const etaLine =
    order.status === "DELIVERED" || order.status === "CANCELLED"
      ? ""
      : ` Estimated arrival is ${riderEta.eta.eta_minutes} minute(s) (${riderEta.eta.distance_km} km remaining).`;

  if (asksWhyLate || delay.severity === "medium" || delay.severity === "high") {
    return `${statusLine}${etaLine} Delay reason (${delay.code}): ${delay.summary} (${timeline.elapsed_minutes_in_current_status} min in current status.)`;
  }

  return `${statusLine}${etaLine}`;
}

async function tryGeminiPhrasing(
  apiKey: string,
  question: string,
  facts: Record<string, unknown>,
  expectedStatus: string
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const prompt = [
      "You are Tomato Live's customer support assistant.",
      "Answer the user's question in 2-3 clear sentences using ONLY the verified tool JSON below.",
      "NEVER invent, change, or guess an order status, ETA, or delay reason.",
      `The exact order status is: ${expectedStatus}. You MUST mention ${expectedStatus} verbatim.`,
      "",
      `User question: ${question}`,
      `Verified tool outputs: ${JSON.stringify(facts)}`,
    ].join("\n");

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 200 },
        }),
      }
    );
    if (!res.ok) return null;

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    // Guardrail: reject LLM output if it omits the verified order status
    if (!text || !text.includes(expectedStatus)) return null;
    return text;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function tryOpenAiPhrasing(
  apiKey: string,
  question: string,
  facts: Record<string, unknown>,
  expectedStatus: string
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0.1,
        max_tokens: 200,
        messages: [
          {
            role: "system",
            content:
              "You are Tomato Live's support assistant. Answer in 2-3 clear sentences strictly from the verified tool JSON provided. Never invent a status, ETA, or delay reason. You must mention the exact order status verbatim.",
          },
          {
            role: "user",
            content: `Question: ${question}\nVerified tool outputs: ${JSON.stringify(facts)}`,
          },
        ],
      }),
    });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text || !text.includes(expectedStatus)) return null;
    return text;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function extractOrderId(
  explicitOrderId: string | undefined,
  question: string
): string | undefined {
  if (explicitOrderId && explicitOrderId.trim().length > 0) {
    return explicitOrderId.trim();
  }
  const match = question.match(/\bord_[a-zA-Z0-9-]+\b/);
  return match?.[0];
}

export async function answerSupportQuestion(
  db: AppDatabase,
  cache: RealtimeCache,
  config: AppConfig,
  user: JwtClaims,
  orderId: string,
  question: string
): Promise<SupportAskResponse> {
  const tools = new SupportToolRunner(
    db,
    cache,
    config.RIDER_OFFLINE_AFTER_SECONDS
  );
  const toolCalls: ToolCallTrace[] = [];

  // Tool 1: get_order_status (real DB lookup — never invents an order)
  const order = await tools.getOrderStatus(orderId);
  if (!order) {
    throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
  }

  // Ownership check before disclosing any order data
  const isAllowed =
    user.role === "admin" ||
    (user.role === "customer" && order.customer_id === user.sub) ||
    (user.role === "restaurant" && order.restaurant_id === user.restaurantId) ||
    (user.role === "rider" && order.rider_id === user.riderId);

  if (!isAllowed) {
    throw AppError.forbidden("You do not have access to this order");
  }

  toolCalls.push({
    name: "get_order_status",
    args: { order_id: orderId },
    result: {
      id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      rider_id: order.rider_id,
      restaurant_name: order.restaurant_name,
    },
  });

  // Tool 2: get_order_timeline
  const timeline = await tools.getOrderTimeline(order);
  toolCalls.push({
    name: "get_order_timeline",
    args: { order_id: orderId },
    result: timeline,
  });

  // Tool 3: get_dispatch_info
  const dispatch = await tools.getDispatchInfo(orderId);
  toolCalls.push({
    name: "get_dispatch_info",
    args: { order_id: orderId },
    result: dispatch,
  });

  // Tool 4: get_rider_and_eta
  const riderEta = await tools.getRiderAndEta(order);
  toolCalls.push({
    name: "get_rider_and_eta",
    args: { order_id: orderId },
    result: riderEta,
  });

  // Tool 5: classify_delay_reason
  const delayReason = tools.classifyDelayReason(order, timeline, dispatch, riderEta);
  toolCalls.push({
    name: "classify_delay_reason",
    args: { order_id: orderId },
    result: delayReason,
  });

  const verifiedFacts = {
    order_status: order.status,
    payment_status: order.payment_status,
    restaurant_name: order.restaurant_name,
    total: order.total,
    currency: order.currency,
    eta_minutes: riderEta.eta.eta_minutes,
    distance_km: riderEta.eta.distance_km,
    rider_id: riderEta.rider_id,
    rider_is_online: riderEta.rider_is_online,
    elapsed_minutes_in_current_status: timeline.elapsed_minutes_in_current_status,
    dispatch_offers: dispatch.offers_summary,
    delay_reason: delayReason,
  };

  let answer: string | null = null;
  let responder: SupportAskResponse["responder"] = "deterministic-tools";

  if (config.GEMINI_API_KEY) {
    answer = await tryGeminiPhrasing(
      config.GEMINI_API_KEY,
      question,
      verifiedFacts,
      order.status
    );
    if (answer) responder = "gemini-tools";
  } else if (config.OPENAI_API_KEY) {
    answer = await tryOpenAiPhrasing(
      config.OPENAI_API_KEY,
      question,
      verifiedFacts,
      order.status
    );
    if (answer) responder = "openai-tools";
  }

  if (!answer) {
    answer = buildDeterministicAnswer(
      question,
      order,
      timeline,
      dispatch,
      riderEta,
      delayReason
    );
    responder = "deterministic-tools";
  }

  return {
    order_id: order.id,
    answer,
    order_status: order.status,
    payment_status: order.payment_status,
    eta_minutes: riderEta.eta.eta_minutes,
    distance_km: riderEta.eta.distance_km,
    delay_reason: delayReason,
    tool_calls: toolCalls,
    grounded: true,
    responder,
  };
}

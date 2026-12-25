export function buildOpenApiSpec() {
  return {
    openapi: "3.0.3",
    info: {
      title: "Tomato Live API",
      version: "0.1.0",
      description:
        "Order dispatch and live tracking backend for India AI Open Round 2. Implements Auth (M1), Orders & State Machine (M2), Rider Locations (M3), Async Dispatch (M4), Live Tracking SSE (M5), Payment Webhooks (M6), AI Support (M7), Eval Actor Hooks, Health, and OpenAPI docs.",
    },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                details: { type: "object", nullable: true },
              },
            },
          },
        },
        RegisterRequest: {
          type: "object",
          required: ["email", "password", "name", "role"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 6 },
            name: { type: "string" },
            role: {
              type: "string",
              enum: ["customer", "restaurant", "rider", "admin"],
            },
            restaurant_name: { type: "string" },
            lat: { type: "number" },
            lng: { type: "number" },
            capacity: { type: "integer", minimum: 1, maximum: 10 },
          },
        },
        LoginRequest: {
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string" },
          },
        },
        EvalActorsRequest: {
          type: "object",
          properties: {
            riders: { type: "integer", minimum: 0, example: 3 },
            restaurants: { type: "integer", minimum: 0, example: 1 },
            customers: { type: "integer", minimum: 0, example: 2 },
            near: {
              type: "object",
              properties: {
                lat: { type: "number", example: 12.9716 },
                lng: { type: "number", example: 77.5946 },
              },
            },
            rider_capacity: { type: "integer", minimum: 1, example: 2 },
          },
        },
        EvalActorsResponse: {
          type: "object",
          properties: {
            riders: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  token: { type: "string" },
                  capacity: { type: "integer" },
                },
              },
            },
            restaurants: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  token: { type: "string" },
                },
              },
            },
            customers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  token: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
    paths: {
      "/health": {
        get: {
          tags: ["System"],
          summary: "Health check",
          responses: {
            "200": {
              description: "Service is healthy",
            },
          },
        },
      },
      "/api/auth/register": {
        post: {
          tags: ["Auth (M1)"],
          summary: "Register a user (customer, restaurant, rider, admin)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/RegisterRequest" },
              },
            },
          },
          responses: {
            "201": { description: "User registered and JWT issued" },
            "400": {
              description: "Validation error",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            "409": { description: "Email already exists" },
          },
        },
      },
      "/api/auth/login": {
        post: {
          tags: ["Auth (M1)"],
          summary: "Login and obtain JWT token",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/LoginRequest" },
              },
            },
          },
          responses: {
            "200": { description: "Authenticated" },
            "401": { description: "Invalid credentials" },
          },
        },
      },
      "/api/auth/me": {
        get: {
          tags: ["Auth (M1)"],
          summary: "Get current authenticated user profile",
          security: [{ bearerAuth: [] }],
          responses: {
            "200": { description: "Current user claims" },
            "401": { description: "Missing or invalid JWT" },
          },
        },
      },
      "/api/eval/actors": {
        post: {
          tags: ["Eval Hooks"],
          summary: "Create evaluation actors (requires ENABLE_EVAL_HOOKS=true)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/EvalActorsRequest" },
              },
            },
          },
          responses: {
            "201": {
              description: "Created riders, restaurants, and customers with JWT tokens",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/EvalActorsResponse" },
                },
              },
            },
            "404": { description: "Eval hooks disabled" },
          },
        },
      },
      "/api/orders": {
        post: {
          tags: ["Orders (M2)"],
          summary: "Create a new order (idempotent via Idempotency-Key header)",
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["restaurant_id", "items", "delivery"],
                  properties: {
                    restaurant_id: { type: "string" },
                    items: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["name", "quantity", "price"],
                        properties: {
                          name: { type: "string" },
                          quantity: { type: "integer", minimum: 1 },
                          price: { type: "number", minimum: 0 },
                        },
                      },
                    },
                    total: { type: "number", minimum: 0 },
                    currency: { type: "string", default: "INR" },
                    delivery: {
                      type: "object",
                      required: ["lat", "lng"],
                      properties: {
                        lat: { type: "number" },
                        lng: { type: "number" },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Order created (includes id, status, total)" },
            "200": { description: "Existing order returned for duplicate Idempotency-Key" },
            "401": { description: "Unauthorized" },
          },
        },
      },
      "/api/orders/{id}": {
        get: {
          tags: ["Orders (M2)"],
          summary: "Get order details and transition history",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Order details" },
            "403": { description: "Forbidden" },
            "404": { description: "Order not found" },
          },
        },
      },
      "/api/orders/{id}/track": {
        get: {
          tags: ["Live Tracking (M5)"],
          summary: "Stream real-time order status, rider location, and updating ETA via SSE",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            {
              name: "token",
              in: "query",
              required: false,
              schema: { type: "string" },
              description: "Optional JWT query parameter for browser EventSource clients",
            },
          ],
          responses: {
            "200": {
              description: "text/event-stream emitting snapshot and update events",
              content: {
                "text/event-stream": {
                  schema: { type: "string" },
                },
              },
            },
            "401": { description: "Unauthorized" },
            "403": { description: "Forbidden" },
            "404": { description: "Order not found" },
          },
        },
      },
      "/api/orders/{id}/status": {
        post: {
          tags: ["Orders (M2)"],
          summary: "Transition order status (enforces state machine & payment-before-accept)",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status"],
                  properties: {
                    status: {
                      type: "string",
                      enum: [
                        "PLACED",
                        "ACCEPTED",
                        "READY",
                        "PICKED_UP",
                        "DELIVERED",
                        "CANCELLED",
                      ],
                    },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Order status updated" },
            "409": { description: "Illegal state transition or payment required" },
          },
        },
      },
      "/api/payments/webhook": {
        post: {
          tags: ["Payments (M6)"],
          summary: "Process signed payment webhook (HMAC-SHA256 + replay protection + idempotency)",
          parameters: [
            {
              name: "X-Signature",
              in: "header",
              required: true,
              schema: { type: "string", example: "t=1700000000,v1=<hex>" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["id", "type", "data"],
                  properties: {
                    id: { type: "string" },
                    type: {
                      type: "string",
                      enum: ["payment.succeeded", "payment.failed"],
                    },
                    data: {
                      type: "object",
                      required: ["order_id", "amount"],
                      properties: {
                        order_id: { type: "string" },
                        amount: { type: "number" },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Webhook processed (idempotent)" },
            "401": { description: "Invalid signature or replay detected" },
          },
        },
      },
      "/api/riders/{id}/location": {
        post: {
          tags: ["Riders & Dispatch (M3/M4)"],
          summary: "Ingest rider GPS ping (Redis GEO + 60s TTL heartbeat)",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["lat", "lng"],
                  properties: {
                    lat: { type: "number", example: 12.9716 },
                    lng: { type: "number", example: 77.5946 },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Location updated" },
            "403": { description: "Forbidden" },
          },
        },
      },
      "/api/riders/{id}/offers": {
        get: {
          tags: ["Riders & Dispatch (M3/M4)"],
          summary: "List active non-expired dispatch offers for a rider",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Pending offers",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      offers: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            offer_id: { type: "string" },
                            order_id: { type: "string" },
                            distance_km: { type: "number", nullable: true },
                            expires_at: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/riders/{id}/offers/{offerId}/accept": {
        post: {
          tags: ["Riders & Dispatch (M3/M4)"],
          summary: "Accept a dispatch offer (atomic, zero double-assignment, enforces capacity)",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "offerId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Offer accepted and order assigned" },
            "409": { description: "Already assigned, expired, or rider at capacity" },
          },
        },
      },
      "/api/dispatch/metrics": {
        get: {
          tags: ["Riders & Dispatch (M3/M4)"],
          summary: "Live surge multiplier, demand/supply ratio, and batched-rider metrics (Bonus)",
          responses: {
            "200": { description: "Current dispatch and surge metrics" },
          },
        },
      },
      "/api/support/ask": {
        post: {
          tags: ["AI Support (M7)"],
          summary: "Answer order status & delay questions strictly from real DB/Redis tool calls",
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["question"],
                  properties: {
                    order_id: {
                      type: "string",
                      description: "Order ID (optional if included inside question text)",
                    },
                    question: {
                      type: "string",
                      example: "Where is my order and why is it late?",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Grounded answer with delay_reason classification and tool_calls trace",
            },
            "400": { description: "Missing question or order_id" },
            "403": { description: "Forbidden" },
            "404": { description: "Order not found (never fabricates a status)" },
          },
        },
      },
    },
  };
}

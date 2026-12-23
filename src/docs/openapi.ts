export function buildOpenApiSpec() {
  return {
    openapi: "3.0.3",
    info: {
      title: "Tomato Live API",
      version: "0.1.0",
      description:
        "Order dispatch and live tracking backend for India AI Open Round 2. Phase 1 implements Auth (M1), Eval Actor Hooks, Health, and OpenAPI docs. Remaining contract endpoints are documented and added phase by phase.",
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
    },
  };
}

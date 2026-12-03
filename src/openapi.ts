import { Env } from "./types";
import { jsonResponse } from "./utils";

export function renderOpenApiSpec(env: Env): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "https://example.workers.dev").replace(/\/$/, "");
  const spec = {
    openapi: "3.1.0",
    info: {
      title: "Agentic Error-Tax Oracle API",
      version: "1.0.0",
      description:
        "Deterministic, verified fix patches for runtime errors, library breaking changes (Next.js, React, Cloudflare, Stripe, Pydantic, FastAPI), and Japanese API quirks (LINE, Rakuten, PayPay, jGrants). Designed for autonomous coding AI agents to save 3,000-8,000 debugging tokens per call.",
    },
    servers: [{ url: baseUrl }],
    paths: {
      "/v1/resolve": {
        post: {
          operationId: "resolveRuntimeError",
          summary: "Resolve a runtime error or breaking change into a verified minimal code patch",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["error_message"],
                  properties: {
                    error_message: {
                      type: "string",
                      example: "Route used params.id. params should be awaited before using its properties",
                    },
                    ecosystem: { type: "string", example: "node" },
                    package_name: { type: "string", example: "next" },
                    package_version: { type: "string", example: "15.1.0" },
                    error_code: { type: "string", example: "SYNC_DYNAMIC_APIS" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Verified patch or queued fingerprint",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "402": {
              description: "Free sandbox quota exceeded; payment required via RapidAPI, Stripe, or x402",
            },
          },
        },
      },
      "/v1/patches": {
        get: {
          operationId: "listVerifiedPatches",
          summary: "Search verified breaking-change patches by package or ecosystem",
          parameters: [
            { name: "package_name", in: "query", schema: { type: "string" } },
            { name: "ecosystem", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "List of verified patches" } },
        },
      },
      "/v1/stats": {
        get: {
          operationId: "getOracleStats",
          summary: "Public real-time oracle stats (total patches, resolutions, tokens saved)",
          responses: { "200": { description: "Stats payload" } },
        },
      },
    },
  };
  return jsonResponse(spec);
}

export function renderLlmsTxt(env: Env): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const txt = [
    `# ${env.ORACLE_NAME || "ErrorTax Oracle"}`,
    `> Deterministic verified code-patch oracle for autonomous AI coding agents and CI/CD pipelines.`,
    ``,
    `## Endpoints`,
    `- POST ${baseUrl}/v1/resolve : Submit { error_message, ecosystem, package_name } -> returns verified minimal code fix JSON`,
    `- POST ${baseUrl}/mcp : Native Model Context Protocol (MCP) JSON-RPC 2.0 server`,
    `- GET ${baseUrl}/openapi.json : OpenAPI 3.1 specification`,
    `- GET ${baseUrl}/v1/stats : Live token-savings telemetry`,
    ``,
    `## Supported Ecosystems`,
    `- Node.js / TypeScript (Next.js, React 19, Stripe, OpenAI, Gemini, Prisma, Vite)`,
    `- Python (Pydantic v2, FastAPI)`,
    `- Cloudflare Workers & D1`,
    `- Japanese APIs (LINE Messaging API, Rakuten Web Service, PayPay OPA, Digital Agency jGrants)`,
  ].join("\n");
  return new Response(txt, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

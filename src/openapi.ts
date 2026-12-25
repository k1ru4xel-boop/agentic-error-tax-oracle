import { PROMOTED_TOOL_CATALOG } from "./tools";
import { Env } from "./types";
import { jsonResponse } from "./utils";

export function renderOpenApiSpec(env: Env): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "https://example.workers.dev").replace(/\/$/, "");
  const spec = {
    openapi: "3.1.0",
    info: {
      title: "Agentic Error-Tax Oracle API",
      version: "2.0.0",
      description:
        "Deterministic, verified fix patches + executable Japanese business/API M2M tools (Invoice check digit, PayPay OPA HMAC, LINE signature, Stripe JPY zero-decimal, jGrants query builder, Era/Zengin normalizer). No-Cure-No-Pay billing.",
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
              description: "Verified patch or queued fingerprint (miss does not consume quota)",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "402": {
              description: "Free sandbox quota exceeded; payment required via RapidAPI, Stripe, or x402",
            },
          },
        },
      },
      "/v1/tools/execute": {
        post: {
          operationId: "executeJpM2mTool",
          summary: "Execute a promoted deterministic Japanese M2M tool (Invoice, PayPay HMAC, LINE sig, Stripe JPY, jGrants, Era/Zengin)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["tool", "params"],
                  properties: {
                    tool: {
                      type: "string",
                      enum: PROMOTED_TOOL_CATALOG.map((t) => t.name),
                      example: "jp_invoice_validate",
                    },
                    params: {
                      type: "object",
                      example: { invoice_number: "T7000012050002" },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Deterministic execution output" },
            "402": { description: "Payment required" },
          },
        },
      },
      "/v1/feedback": {
        post: {
          operationId: "submitResolutionFeedback",
          summary: "Report whether a resolution_id resolved the error (improves evolutionary selection)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["resolution_id", "helpful"],
                  properties: {
                    resolution_id: { type: "string" },
                    helpful: { type: "boolean" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Feedback recorded" } },
        },
      },
      "/v1/patches": {
        get: {
          operationId: "listVerifiedPatches",
          summary: "Search verified breaking-change patches by package or ecosystem (paid rails return full patch_code)",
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
    `> Deterministic verified code-patch oracle & Japanese M2M execution tools for autonomous AI coding agents and CI/CD pipelines. (No-Cure-No-Pay billing)`,
    ``,
    `## Endpoints`,
    `- POST ${baseUrl}/v1/resolve : Submit { error_message, ecosystem, package_name } -> returns verified minimal code fix JSON (cache miss does NOT consume quota)`,
    `- POST ${baseUrl}/v1/tools/execute : Execute deterministic Japanese M2M tools (${PROMOTED_TOOL_CATALOG.map((t) => t.name).join(", ")})`,
    `- POST ${baseUrl}/v1/feedback : Report { resolution_id, helpful } to guide autonomous patch curation`,
    `- POST ${baseUrl}/mcp : Native Model Context Protocol (MCP) JSON-RPC 2.0 server`,
    `- GET ${baseUrl}/openapi.json : OpenAPI 3.1 specification`,
    `- GET ${baseUrl}/sitemap.xml : Index of all verified fix pages`,
    `- GET ${baseUrl}/v1/stats : Live token-savings telemetry`,
    ``,
    `## Supported Ecosystems`,
    `- Node.js / TypeScript (Next.js, React 19, Stripe, OpenAI, Gemini, Prisma, Vite)`,
    `- Python (Pydantic v2, FastAPI)`,
    `- Cloudflare Workers & D1`,
    `- Japanese APIs & Business Specs (LINE, Rakuten, PayPay OPA, jGrants, Qualified Invoice T+13, Japanese Era/Zengin)`,
  ].join("\n");
  return new Response(txt, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

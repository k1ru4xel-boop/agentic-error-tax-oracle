import { PROMOTED_TOOL_CATALOG } from "./tools";
import { Env } from "./types";
import { jsonResponse } from "./utils";

export function renderOpenApiSpec(env: Env): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "https://example.workers.dev").replace(/\/$/, "");
  const spec = {
    openapi: "3.1.0",
    info: {
      title: "Agentic Error-Tax Oracle API",
      version: "2.2.0",
      description:
        "Deterministic, verified fix patches + executable Japanese business & webhook verification M2M tools (Invoice T+13, NTA 13-digit Corporate Number, Webhook HMAC Verify for Stripe/GitHub/Shopify, PayPay OPA HMAC, LINE signature, Stripe JPY zero-decimal, jGrants query builder, Era/Zengin normalizer). No-Cure-No-Pay billing across Stripe (Pro & Credit Packs), x402 v1/v2 (Base USDC), Apify Store, and RapidAPI.",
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
              description: "Verified patch or queued fingerprint (miss does not consume quota or settle x402)",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "402": {
              description: "Free sandbox quota exceeded; payment required via Stripe, x402 (PAYMENT-REQUIRED), Apify, or RapidAPI",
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
      "/v1/checkout/session": {
        post: {
          operationId: "createStripeCheckoutSession",
          summary: "Create a Stripe Checkout URL for a Monthly Pro API Key or One-Time Credit Pack",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    plan: { type: "string", enum: ["pro", "credits"], default: "pro" },
                    currency: { type: "string", enum: ["jpy", "usd"], default: "usd" },
                    email: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Checkout URL payload" },
            "503": { description: "Stripe checkout not yet configured" },
          },
        },
      },
      "/v1/keys/usage": {
        get: {
          operationId: "getApiKeyUsage",
          summary: "Inspect remaining calls and plan status for an X-API-Key",
          responses: {
            "200": { description: "Key usage and remaining quota" },
            "401": { description: "Missing or invalid API key" },
          },
        },
      },
      "/v1/billing/portal": {
        post: {
          operationId: "createBillingPortalSession",
          summary: "Create a Stripe Customer Portal URL to manage subscription/payment method",
          responses: { "200": { description: "Stripe Customer Portal session URL" } },
        },
      },
      "/api/v1/catalog": {
        get: {
          operationId: "getPricingCatalog",
          summary: "Machine-readable pricing catalog and enabled payment rails",
          responses: { "200": { description: "Pricing catalog JSON" } },
        },
      },
      "/v1/stats": {
        get: {
          operationId: "getOracleStats",
          summary: "Public real-time oracle stats (total patches, resolutions, tokens saved)",
          responses: { "200": { description: "Stats payload" } },
        },
      },
      "/v1/audit/dependencies": {
        post: {
          operationId: "auditDependencies",
          summary: "Batch-audit dependencies (package.json / requirements.txt / map) for verified breaking changes (No-Cure-No-Pay: 0 findings is free)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    dependencies: { type: "object" },
                    package_json: { type: "string" },
                    requirements_txt: { type: "string" },
                    packages: { type: "array", items: { type: "string" } },
                    ecosystem: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Audit findings or clean report" },
            "402": { description: "Payment required" },
          },
        },
      },
      "/v1/keys/recover": {
        post: {
          operationId: "recoverApiKey",
          summary: "Recover API key using Stripe checkout session_id or trigger email resend via RESEND_API_KEY",
          responses: { "200": { description: "Recovery result or email dispatch confirmation" } },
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
    `- POST ${baseUrl}/v1/resolve : Submit { error_message, ecosystem, package_name } -> returns verified minimal code fix JSON (cache miss does NOT consume quota or settle x402)`,
    `- POST ${baseUrl}/v1/tools/execute : Execute deterministic Japanese M2M & webhook tools (${PROMOTED_TOOL_CATALOG.map((t) => t.name).join(", ")})`,
    `- POST ${baseUrl}/v1/audit/dependencies : Batch-scan dependencies / package.json / requirements.txt for breaking-change traps (clean = free)`,
    `- POST ${baseUrl}/v1/feedback : Report { resolution_id, helpful } to guide autonomous patch curation`,
    `- POST ${baseUrl}/mcp : Native Model Context Protocol (MCP) Streamable HTTP JSON-RPC 2.0 server`,
    `- GET ${baseUrl}/.well-known/mcp/server-card.json : MCP Server Card (SEP-1649/SEP-2127)`,
    `- GET ${baseUrl}/.well-known/x402 : x402 v2 machine payment discovery manifest`,
    `- GET ${baseUrl}/api/v1/catalog : Pricing & payment-rails catalog (Stripe, x402, Apify, RapidAPI)`,
    `- POST ${baseUrl}/v1/checkout/session : Create Stripe Pro / Credit Pack checkout link`,
    `- POST ${baseUrl}/v1/keys/recover : Recover API key by checkout session_id or request email resend`,
    `- GET ${baseUrl}/v1/keys/usage : Check API key remaining quota`,
    `- GET ${baseUrl}/openapi.json : OpenAPI 3.1 specification`,
    `- GET ${baseUrl}/sitemap.xml : Index of all verified fix pages`,
    `- GET ${baseUrl}/v1/stats : Live token-savings telemetry`,
    ``,
    `## Supported Ecosystems`,
    `- Node.js / TypeScript (Next.js, React 19, Vite 6, Tailwind v4, Drizzle, Prisma, Stripe, OpenAI, Gemini, Anthropic)`,
    `- Python (Pydantic v2, FastAPI, SQLAlchemy 2.0)`,
    `- Cloudflare Workers & D1`,
    `- Japanese APIs & Business Specs (LINE, Rakuten, PayPay OPA, freee, kintone, jGrants, Qualified Invoice T+13, NTA 13-digit Corp Number, Japanese Era/Zengin)`,
  ].join("\n");
  return new Response(txt, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

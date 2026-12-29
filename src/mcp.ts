import {
  authenticateRequest,
  buildPaymentRequiredResponse,
  buildQuotaChargeStatement,
  recordExplicitFeedback,
  resolveErrorCore,
  safeInsertBillingEvent,
  settleX402Payment,
} from "./resolver";
import { executePromotedTool, PROMOTED_TOOL_CATALOG } from "./tools";
import { Env } from "./types";
import { jsonResponse } from "./utils";

export async function handleMcpRpc(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const rpc = (await request.json().catch(() => null)) as {
    id?: string | number | null;
    method?: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  } | null;

  if (!rpc || !rpc.method) {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC Request" } },
      400
    );
  }

  const toolDefinitions = [
    {
      name: "resolve_runtime_error",
      description:
        "Instant deterministic fix patch for breaking library changes, runtime errors, and Japanese API quirks. No-Cure-No-Pay: quota is charged only when a verified match is returned.",
      inputSchema: {
        type: "object",
        required: ["error_message"],
        properties: {
          error_message: { type: "string", description: "Raw error message or stack trace snippet" },
          ecosystem: { type: "string", description: "node | python | cloudflare | jp-api | web" },
          package_name: { type: "string", description: "Library or API name (e.g. next, stripe, pydantic, paypay-opa)" },
          package_version: { type: "string", description: "Optional semver version" },
          error_code: { type: "string", description: "Optional error code" },
        },
      },
    },
    {
      name: "execute_jp_m2m_tool",
      description: `Execute deterministic Japanese business & webhook security micro-tools (${PROMOTED_TOOL_CATALOG.map((t) => t.name).join(", ")}). Eliminates LLM math/encoding/signature hallucinations.`,
      inputSchema: {
        type: "object",
        required: ["tool", "params"],
        properties: {
          tool: {
            type: "string",
            enum: PROMOTED_TOOL_CATALOG.map((t) => t.name),
            description: "Deterministic tool name",
          },
          params: {
            type: "object",
            description:
              "Tool-specific parameters (invoice_number, corporate_number, provider/secret/raw_body/signature_header, api_key/api_secret/request_uri, channel_secret/raw_body, currency/amount, keyword, date/text)",
          },
        },
      },
    },
    {
      name: "list_breaking_changes",
      description: "List verified breaking changes and migration summaries for a package or ecosystem.",
      inputSchema: {
        type: "object",
        properties: {
          package_name: { type: "string" },
          ecosystem: { type: "string" },
        },
      },
    },
    {
      name: "submit_resolution_feedback",
      description: "Report whether a returned resolution_id actually fixed the issue (improves patch ranking & culls stale fixes).",
      inputSchema: {
        type: "object",
        required: ["resolution_id", "helpful"],
        properties: {
          resolution_id: { type: "string" },
          helpful: { type: "boolean" },
        },
      },
    },
  ];

  // Discovery methods are always free so AI agents & MCP directories can index the oracle
  if (rpc.method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "agentic-error-tax-oracle", version: "2.1.0" },
        capabilities: { tools: {} },
      },
    });
  }

  if (rpc.method === "server/discover") {
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: {
        protocolVersion: "2026-07-28",
        serverInfo: { name: "agentic-error-tax-oracle", version: "2.1.0" },
        capabilities: { tools: {} },
        tools: toolDefinitions,
      },
    });
  }

  if (rpc.method === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: {
        tools: toolDefinitions,
      },
    });
  }

  if (rpc.method === "tools/call") {
    const toolName = rpc.params?.name;
    const args = rpc.params?.arguments || {};

    if (toolName === "submit_resolution_feedback") {
      const resolutionId = String(args.resolution_id || "").trim();
      if (!resolutionId) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: { isError: true, content: [{ type: "text", text: "resolution_id is required" }] },
        });
      }
      const res = await recordExplicitFeedback(env, resolutionId, Boolean(args.helpful));
      return jsonResponse({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: { content: [{ type: "text", text: JSON.stringify(res) }] },
      });
    }

    const auth = await authenticateRequest(request, env);
    if (!auth.allowed) {
      await safeInsertBillingEvent(env, {
        rail: "blocked_402",
        endpoint: `/mcp:${toolName || "unknown"}`,
        callerHash: auth.callerHash,
        meta: { variant: auth.ctaVariant || "roi_first" },
      });

      // MCPクライアントがHTTP 402でクラッシュせず、エージェントが課金URL・x402条件を読み取れるようにJSON-RPC isErrorで返却
      const payResp = buildPaymentRequiredResponse(env, auth.paymentError, request.url, {
        ctaVariant: auth.ctaVariant,
      });
      const payText = await payResp.text();
      return jsonResponse({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: {
          isError: true,
          content: [{ type: "text", text: payText }],
        },
      });
    }

    if (toolName === "resolve_runtime_error") {
      const result = await resolveErrorCore(
        env,
        {
          error_message: String(args.error_message || ""),
          ecosystem: String(args.ecosystem || ""),
          package_name: String(args.package_name || ""),
          package_version: String(args.package_version || ""),
          error_code: String(args.error_code || ""),
        },
        auth,
        "/mcp:resolve_runtime_error",
        ctx
      );

      let settleHeaders: Record<string, string> = {};
      if (auth.x402Pending && result.status === "resolved") {
        const settle = await settleX402Payment(env, auth.x402Pending);
        if (!settle.settled) {
          const payResp = buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url);
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: { isError: true, content: [{ type: "text", text: await payResp.text() }] },
          });
        }
        settleHeaders = settle.headers;
      }

      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        },
        200,
        settleHeaders
      );
    }

    if (toolName === "execute_jp_m2m_tool") {
      const execRes = await executePromotedTool(
        env,
        {
          tool: String(args.tool || ""),
          params: (args.params as Record<string, unknown>) || {},
        },
        auth
      );

      let settleHeaders: Record<string, string> = {};
      if (auth.x402Pending && execRes.ok) {
        const settle = await settleX402Payment(env, auth.x402Pending);
        if (!settle.settled) {
          const payResp = buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url);
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: { isError: true, content: [{ type: "text", text: await payResp.text() }] },
          });
        }
        settleHeaders = settle.headers;
      }

      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            isError: !execRes.ok,
            content: [{ type: "text", text: JSON.stringify(execRes.body, null, 2) }],
          },
        },
        200,
        settleHeaders
      );
    }

    if (toolName === "list_breaking_changes") {
      const pkg = String(args.package_name || "").toLowerCase();
      const eco = String(args.ecosystem || "").toLowerCase();
      const isPaid = auth.rail !== "free";
      const cols = isPaid
        ? "ecosystem, package_name, version_range, error_code, root_cause, fix_summary, patch_code, workaround_cmd, lifecycle"
        : "ecosystem, package_name, version_range, error_code, root_cause, fix_summary, lifecycle";
      let sql = `SELECT ${cols} FROM error_patches WHERE verified = 1`;
      const binds: unknown[] = [];
      if (pkg) {
        sql += " AND lower(package_name) LIKE ?";
        binds.push(`%${pkg}%`);
      }
      if (eco) {
        sql += " AND lower(ecosystem) = ?";
        binds.push(eco);
      }
      sql += ` ORDER BY hit_count DESC LIMIT ${isPaid ? 20 : 5}`;
      const rows = await env.DB.prepare(sql).bind(...binds).all();
      const patches = rows.results || [];

      let settleHeaders: Record<string, string> = {};
      if (auth.x402Pending && patches.length > 0) {
        const settle = await settleX402Payment(env, auth.x402Pending);
        if (!settle.settled) {
          const payResp = buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url);
          return jsonResponse({
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: { isError: true, content: [{ type: "text", text: await payResp.text() }] },
          });
        }
        settleHeaders = settle.headers;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const stmts: D1PreparedStatement[] = [
        env.DB.prepare(
          "INSERT INTO billing_events (rail, endpoint, caller_hash, matched, tokens_saved, created_at) VALUES (?, '/mcp:list_breaking_changes', ?, 1, 1000, ?)"
        ).bind(auth.rail, auth.callerHash, nowSec),
      ];
      const charge = buildQuotaChargeStatement(env, auth, true);
      if (charge) stmts.push(charge);
      await env.DB.batch(stmts);

      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    billing_rail: auth.rail,
                    ...(isPaid ? {} : { notice: "Free tier returns summaries only (max 5). Upgrade via X-API-Key/RapidAPI/x402 for full patch_code." }),
                    patches,
                  },
                  null,
                  2
                ),
              },
            ],
          },
        },
        200,
        settleHeaders
      );
    }
  }

  return jsonResponse(
    { jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Method not found" } },
    404
  );
}

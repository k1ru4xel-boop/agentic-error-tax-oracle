import {
  auditDependenciesCore,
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

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

function mcpHeaders(sessionId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Mcp-Session-Id": sessionId,
    ...extra,
  };
}

export async function handleMcpRpc(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const rawBody = (await request.json().catch(() => null)) as JsonRpcReq | JsonRpcReq[] | null;
  if (!rawBody || (typeof rawBody === "object" && !Array.isArray(rawBody) && !rawBody.method)) {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC Request" } },
      400
    );
  }

  const sessionId = request.headers.get("Mcp-Session-Id")?.trim() || crypto.randomUUID();
  const baseHeaders = mcpHeaders(sessionId);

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
      name: "audit_dependencies",
      description:
        "Batch-scan dependencies (dependencies object, package_json, or requirements_txt) against verified breaking-change traps. No-Cure-No-Pay: clean results (0 findings) consume zero quota.",
      inputSchema: {
        type: "object",
        properties: {
          dependencies: { type: "object", description: "Map of package_name -> version" },
          package_json: { type: "string", description: "Raw package.json contents" },
          requirements_txt: { type: "string", description: "Raw Python requirements.txt contents" },
          packages: { type: "array", items: { type: "string" } },
          ecosystem: { type: "string" },
        },
      },
    },
    {
      name: "list_breaking_changes",
      description:
        "List verified breaking changes and migration summaries for a package or ecosystem (0 matches consume zero quota).",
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
      description:
        "Report whether a returned resolution_id actually fixed the issue (improves patch ranking & culls stale fixes).",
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

  async function processSingleRpc(rpc: JsonRpcReq): Promise<{
    isNotification: boolean;
    payload?: Record<string, unknown>;
    extraHeaders?: Record<string, string>;
  }> {
    if (!rpc || !rpc.method) {
      return {
        isNotification: false,
        payload: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC Request" } },
      };
    }

    // MCP JSON-RPC Notifications (no id, or notifications/* methods like notifications/initialized) MUST NOT emit error or response body
    const isNotification = rpc.id === undefined || rpc.method.startsWith("notifications/");
    if (isNotification && rpc.method.startsWith("notifications/")) {
      return { isNotification: true };
    }
    if (isNotification && rpc.method === "ping") {
      return { isNotification: true };
    }

    if (rpc.method === "ping") {
      return {
        isNotification: false,
        payload: { jsonrpc: "2.0", id: rpc.id ?? null, result: {} },
      };
    }

    // Discovery methods are always free so AI agents & MCP directories can index the oracle
    if (rpc.method === "initialize") {
      return {
        isNotification: false,
        payload: {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            protocolVersion: "2025-11-25",
            serverInfo: { name: "agentic-error-tax-oracle", version: "2.2.0" },
            capabilities: { tools: {} },
          },
        },
      };
    }

    if (rpc.method === "server/discover") {
      return {
        isNotification: false,
        payload: {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            protocolVersion: "2026-07-28",
            serverInfo: { name: "agentic-error-tax-oracle", version: "2.2.0" },
            capabilities: { tools: {} },
            tools: toolDefinitions,
          },
        },
      };
    }

    if (rpc.method === "tools/list") {
      return {
        isNotification: false,
        payload: {
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: { tools: toolDefinitions },
        },
      };
    }

    if (rpc.method === "tools/call") {
      const toolName = rpc.params?.name;
      const args = rpc.params?.arguments || {};

      if (toolName === "submit_resolution_feedback") {
        const resolutionId = String(args.resolution_id || "").trim();
        if (!resolutionId) {
          return {
            isNotification: false,
            payload: {
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              result: { isError: true, content: [{ type: "text", text: "resolution_id is required" }] },
            },
          };
        }
        const res = await recordExplicitFeedback(env, resolutionId, Boolean(args.helpful));
        return {
          isNotification: false,
          payload: {
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: { content: [{ type: "text", text: JSON.stringify(res) }] },
          },
        };
      }

      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await safeInsertBillingEvent(env, {
          rail: "blocked_402",
          endpoint: `/mcp:${toolName || "unknown"}`,
          callerHash: auth.callerHash,
          meta: { variant: auth.ctaVariant || "roi_first" },
        });

        const payResp = buildPaymentRequiredResponse(env, auth.paymentError, request.url, {
          ctaVariant: auth.ctaVariant,
        });
        const payText = await payResp.text();
        return {
          isNotification: false,
          payload: {
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: {
              isError: true,
              content: [{ type: "text", text: payText }],
            },
          },
        };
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
            const payResp = buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url, {
              ctaVariant: auth.ctaVariant,
            });
            return {
              isNotification: false,
              payload: {
                jsonrpc: "2.0",
                id: rpc.id ?? null,
                result: { isError: true, content: [{ type: "text", text: await payResp.text() }] },
              },
            };
          }
          settleHeaders = settle.headers;
        }

        return {
          isNotification: false,
          extraHeaders: settleHeaders,
          payload: {
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: {
              content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            },
          },
        };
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
            const payResp = buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url, {
              ctaVariant: auth.ctaVariant,
            });
            return {
              isNotification: false,
              payload: {
                jsonrpc: "2.0",
                id: rpc.id ?? null,
                result: { isError: true, content: [{ type: "text", text: await payResp.text() }] },
              },
            };
          }
          settleHeaders = settle.headers;
        }

        return {
          isNotification: false,
          extraHeaders: settleHeaders,
          payload: {
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: {
              isError: !execRes.ok,
              content: [{ type: "text", text: JSON.stringify(execRes.body, null, 2) }],
            },
          },
        };
      }

      if (toolName === "audit_dependencies") {
        const auditRes = await auditDependenciesCore(
          env,
          {
            dependencies: (args.dependencies as Record<string, string>) || undefined,
            package_json: args.package_json as string | Record<string, unknown> | undefined,
            requirements_txt: args.requirements_txt ? String(args.requirements_txt) : undefined,
            packages: Array.isArray(args.packages) ? args.packages.map(String) : undefined,
            ecosystem: args.ecosystem ? String(args.ecosystem) : undefined,
          },
          auth,
          "/mcp:audit_dependencies"
        );

        let settleHeaders: Record<string, string> = {};
        if (auth.x402Pending && auditRes.status === "findings_detected") {
          const settle = await settleX402Payment(env, auth.x402Pending);
          if (!settle.settled) {
            const payResp = buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url, {
              ctaVariant: auth.ctaVariant,
            });
            return {
              isNotification: false,
              payload: {
                jsonrpc: "2.0",
                id: rpc.id ?? null,
                result: { isError: true, content: [{ type: "text", text: await payResp.text() }] },
              },
            };
          }
          settleHeaders = settle.headers;
        }

        return {
          isNotification: false,
          extraHeaders: settleHeaders,
          payload: {
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: {
              content: [{ type: "text", text: JSON.stringify(auditRes, null, 2) }],
            },
          },
        };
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
        const hasMatches = patches.length > 0;

        let settleHeaders: Record<string, string> = {};
        if (auth.x402Pending && hasMatches) {
          const settle = await settleX402Payment(env, auth.x402Pending);
          if (!settle.settled) {
            const payResp = buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url, {
              ctaVariant: auth.ctaVariant,
            });
            return {
              isNotification: false,
              payload: {
                jsonrpc: "2.0",
                id: rpc.id ?? null,
                result: { isError: true, content: [{ type: "text", text: await payResp.text() }] },
              },
            };
          }
          settleHeaders = settle.headers;
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            "INSERT INTO billing_events (rail, endpoint, caller_hash, matched, tokens_saved, created_at) VALUES (?, '/mcp:list_breaking_changes', ?, ?, ?, ?)"
          ).bind(auth.rail, auth.callerHash, hasMatches ? 1 : 0, hasMatches ? 1000 : 0, nowSec),
        ];
        const charge = buildQuotaChargeStatement(env, auth, hasMatches);
        if (charge) stmts.push(charge);
        await env.DB.batch(stmts);

        return {
          isNotification: false,
          extraHeaders: settleHeaders,
          payload: {
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      billing_rail: auth.rail,
                      quota_charged: hasMatches,
                      ...(isPaid
                        ? {}
                        : {
                            notice:
                              "Free tier returns summaries only (max 5). Upgrade via X-API-Key/RapidAPI/x402 for full patch_code.",
                          }),
                      patches,
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          },
        };
      }
    }

    return {
      isNotification: false,
      payload: { jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Method not found" } },
    };
  }

  if (Array.isArray(rawBody)) {
    const out: Record<string, unknown>[] = [];
    let mergedHeaders: Record<string, string> = { ...baseHeaders };
    for (const item of rawBody) {
      const r = await processSingleRpc(item);
      if (!r.isNotification && r.payload) {
        out.push(r.payload);
        if (r.extraHeaders) mergedHeaders = { ...mergedHeaders, ...r.extraHeaders };
      }
    }
    if (out.length === 0) {
      return new Response(null, { status: 202, headers: mergedHeaders });
    }
    return jsonResponse(out, 200, mergedHeaders);
  }

  const single = await processSingleRpc(rawBody);
  if (single.isNotification) {
    return new Response(null, { status: 202, headers: baseHeaders });
  }
  return jsonResponse(single.payload, 200, { ...baseHeaders, ...(single.extraHeaders || {}) });
}


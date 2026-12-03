import { Env } from "./types";
import {
  authenticateRequest,
  buildPaymentRequiredResponse,
  resolveErrorCore,
} from "./resolver";
import { jsonResponse } from "./utils";

export async function handleMcpRpc(request: Request, env: Env): Promise<Response> {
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

  // Discovery methods are always free so AI agents & MCP directories can index the oracle
  if (rpc.method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "agentic-error-tax-oracle", version: "1.0.0" },
        capabilities: { tools: {} },
      },
    });
  }

  if (rpc.method === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: {
        tools: [
          {
            name: "resolve_runtime_error",
            description:
              "Instant deterministic fix patch for breaking library changes, runtime errors, and Japanese API quirks (Next.js, React, Cloudflare, Stripe, Pydantic, FastAPI, LINE, Rakuten, PayPay, jGrants). Saves 3,000-8,000 LLM debugging tokens per call.",
            inputSchema: {
              type: "object",
              required: ["error_message"],
              properties: {
                error_message: { type: "string", description: "Raw error message or stack trace snippet" },
                ecosystem: { type: "string", description: "node | python | cloudflare | jp-api | web" },
                package_name: { type: "string", description: "Library or API name (e.g. next, stripe, pydantic, line-messaging-api)" },
                package_version: { type: "string", description: "Optional semver version" },
                error_code: { type: "string", description: "Optional error code" },
              },
            },
          },
          {
            name: "list_breaking_changes",
            description: "List verified breaking changes and migration patches for a specific package or ecosystem.",
            inputSchema: {
              type: "object",
              properties: {
                package_name: { type: "string" },
                ecosystem: { type: "string" },
              },
            },
          },
        ],
      },
    });
  }

  if (rpc.method === "tools/call") {
    const toolName = rpc.params?.name;
    const args = rpc.params?.arguments || {};

    const auth = await authenticateRequest(request, env);
    if (!auth.allowed) {
      return buildPaymentRequiredResponse(env);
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
        auth.rail,
        "/mcp:resolve_runtime_error"
      );

      return jsonResponse({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        },
      });
    }

    if (toolName === "list_breaking_changes") {
      const pkg = String(args.package_name || "").toLowerCase();
      const eco = String(args.ecosystem || "").toLowerCase();
      let sql =
        "SELECT ecosystem, package_name, version_range, error_code, root_cause, fix_summary, patch_code, workaround_cmd FROM error_patches WHERE verified = 1";
      const binds: unknown[] = [];
      if (pkg) {
        sql += " AND lower(package_name) LIKE ?";
        binds.push(`%${pkg}%`);
      }
      if (eco) {
        sql += " AND lower(ecosystem) = ?";
        binds.push(eco);
      }
      sql += " ORDER BY hit_count DESC LIMIT 20";
      const rows = await env.DB.prepare(sql).bind(...binds).all();

      return jsonResponse({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: {
          content: [{ type: "text", text: JSON.stringify({ billing_rail: auth.rail, patches: rows.results || [] }) }],
        },
      });
    }
  }

  return jsonResponse(
    { jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Method not found" } },
    404
  );
}

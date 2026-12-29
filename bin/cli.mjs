#!/usr/bin/env node
/**
 * ErrorTax Oracle CLI & MCP Stdio Bridge (Zero-Dependency)
 * Usage:
 *   ORACLE_API_KEY=eto_pro_... node bin/cli.mjs mcp
 *   ORACLE_API_KEY=eto_pro_... node bin/cli.mjs resolve --eco node --pkg next --msg "..."
 *   node bin/cli.mjs audit package.json
 *   node bin/cli.mjs tool jp_invoice_validate '{"invoice_number":"T7000012050002"}'
 */
import fs from "node:fs";
import readline from "node:readline";

const baseUrl = (
  process.env.ORACLE_URL || "https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev"
).replace(/\/$/, "");
const apiKey = process.env.ORACLE_API_KEY || process.env.ERRORTAX_API_KEY || "";

const args = process.argv.slice(2);
const cmd = args[0];

function getFlag(name) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args.slice(idx + 1, idx + 2)[0] : "";
}

async function runMcpStdioBridge() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sessionId = "";
  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { "X-API-Key": apiKey } : {}),
  };

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...headers,
          ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        },
        body: JSON.stringify(parsed),
      });
      const sid = res.headers.get("Mcp-Session-Id");
      if (sid) sessionId = sid;
      if (res.status === 202 || res.status === 204) continue;
      const txt = await res.text();
      if (txt.trim()) {
        process.stdout.write(`${txt.replace(/\r?\n/g, " ").trim()}\n`);
      }
    } catch (err) {
      if (parsed && parsed.id !== undefined) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: -32000, message: err instanceof Error ? err.message : "Bridge network error" },
          }) + "\n"
        );
      }
    }
  }
}

async function main() {
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "ErrorTax Oracle CLI & MCP Bridge v2.2",
        "Commands:",
        "  mcp                                    Start stdio<->Streamable HTTP MCP bridge for Claude/Cursor",
        "  resolve --msg <error> [--eco <eco>] [--pkg <pkg>] [--code <code>]",
        "  audit [path/to/package.json|requirements.txt]",
        "  tool <tool_name> <json_params>",
        "  stats",
      ].join("\n")
    );
    process.exit(0);
  }

  if (cmd === "mcp") {
    await runMcpStdioBridge();
    return;
  }

  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { "X-API-Key": apiKey } : {}),
  };

  if (cmd === "stats") {
    const res = await fetch(`${baseUrl}/v1/stats`);
    console.log(await res.text());
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === "resolve") {
    const error_message = getFlag("msg") || args[1] || "";
    if (!error_message) {
      console.error("Missing --msg");
      process.exit(1);
    }
    const res = await fetch(`${baseUrl}/v1/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        error_message,
        ecosystem: getFlag("eco"),
        package_name: getFlag("pkg"),
        error_code: getFlag("code"),
      }),
    });
    console.log(await res.text());
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === "audit") {
    const targetPath = args[1] || "package.json";
    const raw = fs.readFileSync(targetPath, "utf-8");
    const payload = targetPath.endsWith(".txt") ? { requirements_txt: raw } : { package_json: raw };
    const res = await fetch(`${baseUrl}/v1/audit/dependencies`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    console.log(await res.text());
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === "tool") {
    const tool = args[1];
    const params = args[2] ? JSON.parse(args[2]) : {};
    if (!tool) {
      console.error("Missing tool name");
      process.exit(1);
    }
    const res = await fetch(`${baseUrl}/v1/tools/execute`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool, params }),
    });
    console.log(await res.text());
    process.exit(res.ok ? 0 : 1);
  }

  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});


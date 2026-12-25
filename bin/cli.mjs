#!/usr/bin/env node
/**
 * ErrorTax Oracle CLI (Zero-Dependency)
 * Usage:
 *   ORACLE_URL=https://... ORACLE_API_KEY=eto_pro_... node bin/cli.mjs resolve --eco node --pkg next --msg "..."
 *   ORACLE_URL=https://... node bin/cli.mjs tool jp_invoice_validate '{"invoice_number":"T7000012050002"}'
 */
const baseUrl = (process.env.ORACLE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const apiKey = process.env.ORACLE_API_KEY || "";

const args = process.argv.slice(2);
const cmd = args[0];

function getFlag(name) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : "";
}

async function main() {
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log([
      "ErrorTax Oracle CLI v2.0",
      "Commands:",
      "  resolve --msg <error> [--eco <ecosystem>] [--pkg <package>] [--code <error_code>]",
      "  tool <tool_name> <json_params>",
      "  stats",
    ].join("\n"));
    process.exit(0);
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

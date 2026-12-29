#!/usr/bin/env node
/**
 * 本番エンドポイント総合疎通・健全性チェックスクリプト
 * 実行: node scripts/verify-prod.mjs <PUBLIC_BASE_URL> [RAPIDAPI_PROXY_SECRET]
 */
const baseUrl = (process.argv[2] || process.env.ORACLE_URL || "").replace(/\/$/, "");
const rapidSecret = process.argv[3] || process.env.RAPIDAPI_PROXY_SECRET || "";

if (!baseUrl) {
  console.error("Usage: node scripts/verify-prod.mjs <PUBLIC_BASE_URL> [RAPIDAPI_PROXY_SECRET]");
  process.exit(1);
}

async function check(name, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await fn();
      console.log(`✅ PASS: ${name}`);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }
  console.error(`❌ FAIL: ${name} -> ${lastErr?.message}`);
  process.exitCode = 1;
}

async function main() {
  console.log(`[verify-prod] Checking ${baseUrl} ...`);
  await new Promise((r) => setTimeout(r, 4000));

  const paths = [
    "/",
    "/robots.txt",
    "/tokushoho",
    "/terms",
    "/openapi.json",
    "/llms.txt",
    "/sitemap.xml",
    "/v1/stats",
    "/.well-known/mcp.json",
    "/.well-known/mcp/server-card.json",
    "/.well-known/mcp",
    "/.well-known/glama.json",
    "/.well-known/x402",
    "/.well-known/agentic-commerce.json",
    "/api/v1/catalog",
    "/fixes/node/nextjs15-async-params",
  ];
  for (const path of paths) {
    await check(`GET ${path}`, async () => {
      const res = await fetch(`${baseUrl}${path}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    });
  }

  await check("POST /mcp (server/discover + tools/list)", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
    });
    const j = await res.json();
    if (!res.ok || !j?.result?.tools?.some((t) => t.name === "execute_jp_m2m_tool")) {
      throw new Error("Missing execute_jp_m2m_tool in MCP discovery");
    }
  });

  const headers = {
    "Content-Type": "application/json",
    ...(rapidSecret ? { "X-RapidAPI-Proxy-Secret": rapidSecret } : {}),
  };

  await check("POST /v1/resolve (Next.js 15 seed hit)", async () => {
    const res = await fetch(`${baseUrl}/v1/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    });
    const j = await res.json();
    if (!res.ok || j.status !== "resolved") throw new Error(`Unexpected response: ${JSON.stringify(j)}`);
  });

  await check("POST /v1/tools/execute (jp_invoice_validate)", async () => {
    const res = await fetch(`${baseUrl}/v1/tools/execute`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "jp_invoice_validate", params: { invoice_number: "T7000012050002" } }),
    });
    const j = await res.json();
    if (!res.ok || j?.result?.valid !== true) throw new Error(`Unexpected tool output: ${JSON.stringify(j)}`);
  });

  await check("POST /v1/tools/execute (jp_corp_number_validate)", async () => {
    const res = await fetch(`${baseUrl}/v1/tools/execute`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "jp_corp_number_validate", params: { corporate_number: "7000012050002" } }),
    });
    const j = await res.json();
    if (!res.ok || j?.result?.valid !== true) throw new Error(`Unexpected corp number output: ${JSON.stringify(j)}`);
  });

  await check("POST /mcp (notifications/initialized -> 202 Accepted)", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    if (res.status !== 202) throw new Error(`Expected 202, got ${res.status}`);
  });

  await check("HEAD /v1/checkout/start (non-404 availability)", async () => {
    const res = await fetch(`${baseUrl}/v1/checkout/start?plan=credits&currency=usd`, { method: "HEAD" });
    if (res.status === 404) throw new Error("Returned 404 on HEAD /v1/checkout/start");
  });

  await check("GET /v1/patches (0 matches consume 0 quota)", async () => {
    const res = await fetch(`${baseUrl}/v1/patches?package_name=nonexistent_pkg_xyz_check`, { headers });
    const j = await res.json();
    if (!res.ok || j.quota_charged !== false) {
      throw new Error(`Expected quota_charged=false, got: ${JSON.stringify(j)}`);
    }
  });

  await check("POST /v1/audit/dependencies (clean 0-finding free policy)", async () => {
    const res = await fetch(`${baseUrl}/v1/audit/dependencies`, {
      method: "POST",
      headers,
      body: JSON.stringify({ packages: ["nonexistent_pkg_xyz_check"] }),
    });
    const j = await res.json();
    if (!res.ok || j.status !== "clean" || j.quota_charged !== false) {
      throw new Error(`Unexpected clean audit response: ${JSON.stringify(j)}`);
    }
  });

  await check("POST /v1/tools/execute (webhook_signature_verify)", async () => {
    const res = await fetch(`${baseUrl}/v1/tools/execute`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tool: "webhook_signature_verify",
        params: { provider: "github", secret: "test_secret", raw_body: "{\"ok\":true}" },
      }),
    });
    const j = await res.json();
    if (!res.ok || !String(j?.result?.expected_header || "").startsWith("sha256=")) {
      throw new Error(`Unexpected webhook output: ${JSON.stringify(j)}`);
    }
  });
}

main();

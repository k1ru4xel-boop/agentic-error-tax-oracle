import { PROMOTED_TOOL_CATALOG } from "./tools";
import { Env, ErrorPatchRow, QueueRow } from "./types";
import { escapeHtml, formatJst, generateSecureKey } from "./utils";

export async function renderLandingPage(env: Env): Promise<Response> {
  const [patchCnt, hitStats, ecoStats, topFixes] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) as cnt FROM error_patches WHERE verified = 1").first<{ cnt: number }>(),
    env.DB.prepare(
      "SELECT COUNT(*) as total_calls, COALESCE(SUM(tokens_saved), 0) as total_tokens FROM billing_events"
    ).first<{ total_calls: number; total_tokens: number }>(),
    env.DB.prepare(
      "SELECT ecosystem, COUNT(*) as cnt FROM error_patches WHERE verified = 1 GROUP BY ecosystem ORDER BY cnt DESC"
    ).all<{ ecosystem: string; cnt: number }>(),
    env.DB.prepare(
      "SELECT ecosystem, slug, fingerprint, package_name, error_code, fix_summary FROM error_patches WHERE verified = 1 ORDER BY hit_count DESC, id ASC LIMIT 12"
    ).all<Pick<ErrorPatchRow, "ecosystem" | "slug" | "fingerprint" | "package_name" | "error_code" | "fix_summary">>(),
  ]);

  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const ecoBadges = (ecoStats.results || [])
    .map((r) => `<span class="badge">${escapeHtml(r.ecosystem)}: ${r.cnt}</span>`)
    .join("");

  const toolCards = PROMOTED_TOOL_CATALOG.map(
    (t) => `<div style="padding:10px 12px;border:1px solid #1e293b;border-radius:8px;background:#020617;">
      <strong style="color:#38bdf8;font-size:13px;">${escapeHtml(t.name)}</strong>
      <div class="muted" style="font-size:12px;">${escapeHtml(t.description)}</div>
    </div>`
  ).join("");

  const fixLinks = (topFixes.results || [])
    .map((f) => {
      const slug = f.slug || f.fingerprint;
      return `<li style="margin-bottom:6px;">
        <a href="/fixes/${encodeURIComponent(f.ecosystem)}/${encodeURIComponent(slug)}">[${escapeHtml(f.package_name)}] ${escapeHtml(f.error_code || slug)}</a>
        <span class="muted"> — ${escapeHtml(f.fix_summary.slice(0, 90))}</span>
      </li>`;
    })
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")} — Deterministic Error Patch API, JP M2M Tools & MCP</title>
<meta name="description" content="Stop burning 5,000+ LLM tokens retrying library breaking changes and Japanese API quirks. Instant verified JSON code patches & deterministic Japanese M2M tools via REST, MCP, and RapidAPI.">
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #020617; color: #e2e8f0; margin: 0; line-height: 1.6; }
  .wrap { max-width: 960px; margin: 0 auto; padding: 32px 20px 60px; }
  .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 22px; margin-bottom: 18px; }
  .kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin: 18px 0; }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
  .val { font-size: 28px; font-weight: 800; color: #38bdf8; }
  .muted { color: #94a3b8; font-size: 13px; }
  .badge { display: inline-block; background: #1e293b; color: #7dd3fc; border: 1px solid #334155; padding: 3px 10px; border-radius: 999px; font-size: 12px; margin: 0 6px 6px 0; }
  pre { background: #020617; border: 1px solid #1e293b; padding: 14px; border-radius: 8px; overflow-x: auto; font-size: 12.5px; color: #a5f3fc; }
  input, select, textarea { width: 100%; background: #020617; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 10px; box-sizing: border-box; font-family: inherit; margin-top: 6px; }
  button, .btn { display: inline-block; background: #2563eb; color: #fff; border: 0; border-radius: 8px; padding: 11px 18px; font-weight: 700; cursor: pointer; text-decoration: none; margin-top: 12px; font-size: 14px; }
  button:hover, .btn:hover { background: #1d4ed8; }
  a { color: #38bdf8; }
</style>
</head>
<body>
<div class="wrap">
  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:16px;">
    <strong style="font-size:18px;color:#fff;">⚡ ${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")}</strong>
    <div class="muted">
      <a href="/openapi.json">OpenAPI 3.1</a> ·
      <a href="/llms.txt">llms.txt</a> ·
      <a href="/sitemap.xml">Sitemap</a> ·
      <a href="/v1/stats">Live Stats</a>
    </div>
  </div>

  <div class="card">
    <h1 style="margin:0 0 8px;font-size:26px;color:#fff;">Token-Arbitrage Error Oracle &amp; Japanese M2M Execution Engine</h1>
    <p class="muted" style="margin:0 0 12px;">AI coding agents waste $0.15–$0.50 in retry tokens on breaking library changes &amp; Japanese API quirks. Query verified deterministic patches or execute Japanese business validators in &lt;15ms for $${escapeHtml(env.PRICE_PER_CALL_USD || "0.03")} (No-Cure-No-Pay: misses do not consume quota).</p>
    <div>${ecoBadges}</div>
    <div class="kpi">
      <div class="card" style="margin:0;"><div class="muted">Verified Patches</div><div class="val">${patchCnt?.cnt || 0}</div></div>
      <div class="card" style="margin:0;"><div class="muted">Agent Calls Handled</div><div class="val">${hitStats?.total_calls || 0}</div></div>
      <div class="card" style="margin:0;"><div class="muted">Est. LLM Tokens Saved</div><div class="val">${(hitStats?.total_tokens || 0).toLocaleString()}</div></div>
    </div>
  </div>

  <div class="card">
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Promoted Deterministic Japanese M2M Tools (POST /v1/tools/execute)</h2>
    <p class="muted" style="margin-top:0;">Zero-hallucination execution tools for check digits, HMAC signatures, currency scaling, and legacy encodings:</p>
    <div class="grid2">${toolCards}</div>
  </div>

  <div class="card">
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Live Sandbox Test (${escapeHtml(env.FREE_DAILY_QUOTA || "5")} free hits/day · misses free)</h2>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
      <div><label class="muted">Ecosystem</label><input id="eco" value="node"></div>
      <div><label class="muted">Package</label><input id="pkg" value="next"></div>
    </div>
    <label class="muted" style="display:block;margin-top:10px;">Error Message</label>
    <textarea id="msg" rows="2">Route used params.id. params should be awaited before using its properties</textarea>
    <button id="testBtn">POST /v1/resolve</button>
    <pre id="out" style="margin-top:14px;">Click button to test live patch resolution...</pre>
  </div>

  <div class="card" id="connect">
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Connect Your AI Agent (MCP / CLI / REST / RapidAPI)</h2>
    <p class="muted">Add directly to Claude Desktop, Cursor, Windsurf, or any MCP-compatible autonomous agent:</p>
    <pre>{
  "mcpServers": {
    "error-tax-oracle": {
      "url": "${escapeHtml(baseUrl)}/mcp",
      "headers": { "X-API-Key": "YOUR_PRO_KEY_OR_OMIT_FOR_FREE_TIER" }
    }
  }
}</pre>
    <div style="display:flex;gap:10px;flex-wrap:wrap;">
      ${env.RAPIDAPI_LISTING_URL ? `<a class="btn" href="${escapeHtml(env.RAPIDAPI_LISTING_URL)}" target="_blank">Subscribe on RapidAPI</a>` : ""}
      ${env.APIFY_ACTOR_URL ? `<a class="btn" style="background:#0f766e;" href="${escapeHtml(env.APIFY_ACTOR_URL)}" target="_blank">Run on Apify Store</a>` : ""}
      ${env.STRIPE_PAYMENT_LINK ? `<a class="btn" style="background:#635bff;" href="${escapeHtml(env.STRIPE_PAYMENT_LINK)}" target="_blank">Get Direct Pro API Key (Stripe)</a>` : ""}
    </div>
  </div>

  <div class="card">
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Verified Error Fix Catalog (Programmatic Index)</h2>
    <ul style="margin:0;padding-left:18px;font-size:13.5px;">${fixLinks || "<li class='muted'>No fixes indexed yet.</li>"}</ul>
  </div>
</div>
<script>
document.getElementById('testBtn').addEventListener('click', async () => {
  const out = document.getElementById('out');
  out.textContent = 'Querying oracle...';
  const res = await fetch('/v1/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ecosystem: document.getElementById('eco').value,
      package_name: document.getElementById('pkg').value,
      error_message: document.getElementById('msg').value
    })
  });
  const text = await res.text();
  out.textContent = 'HTTP ' + res.status + '\\n' + text;
});
</script>
</body>
</html>`;

  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export async function renderFixDetailPage(
  env: Env,
  ecosystem: string,
  slugOrFingerprint: string
): Promise<Response> {
  const patch = await env.DB.prepare(
    `SELECT * FROM error_patches
     WHERE verified = 1 AND lower(ecosystem) = ? AND (slug = ? OR fingerprint = ?)
     LIMIT 1`
  )
    .bind(ecosystem.toLowerCase(), slugOrFingerprint, slugOrFingerprint)
    .first<ErrorPatchRow>();

  if (!patch) {
    return new Response("Fix not found", { status: 404 });
  }

  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const canonical = `${baseUrl}/fixes/${encodeURIComponent(patch.ecosystem)}/${encodeURIComponent(patch.slug || patch.fingerprint)}`;
  const title = `Fix ${patch.package_name} ${patch.error_code || patch.error_pattern.slice(0, 48)} — ErrorTax Oracle`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(patch.fix_summary)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; background: #020617; color: #e2e8f0; margin: 0; line-height: 1.6; }
  .wrap { max-width: 860px; margin: 0 auto; padding: 32px 20px 60px; }
  .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 22px; margin-bottom: 16px; }
  pre { background: #020617; border: 1px solid #1e293b; padding: 14px; border-radius: 8px; overflow-x: auto; font-size: 13px; color: #a5f3fc; }
  .badge { display: inline-block; background: #1e293b; color: #7dd3fc; border: 1px solid #334155; padding: 2px 10px; border-radius: 999px; font-size: 12px; margin-right: 6px; }
  a { color: #38bdf8; }
  .btn { display: inline-block; background: #2563eb; color: #fff; text-decoration: none; padding: 10px 16px; border-radius: 8px; font-weight: 700; font-size: 13px; margin-right: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <div style="margin-bottom:14px;"><a href="/">← ${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")}</a></div>
  <div class="card">
    <div style="margin-bottom:8px;">
      <span class="badge">${escapeHtml(patch.ecosystem)}</span>
      <span class="badge">${escapeHtml(patch.package_name)} (${escapeHtml(patch.version_range)})</span>
      ${patch.error_code ? `<span class="badge">${escapeHtml(patch.error_code)}</span>` : ""}
      <span class="badge">${escapeHtml(patch.lifecycle)}</span>
    </div>
    <h1 style="margin:6px 0 10px;font-size:22px;color:#fff;">${escapeHtml(patch.package_name)}: ${escapeHtml(patch.error_code || patch.error_pattern)}</h1>
    <p><strong>Root Cause:</strong> ${escapeHtml(patch.root_cause)}</p>
    <p><strong>Verified Fix:</strong> ${escapeHtml(patch.fix_summary)}</p>
    <h3 style="margin-bottom:6px;color:#fff;">Minimal Patch Code</h3>
    <pre>${escapeHtml(patch.patch_code)}</pre>
    ${patch.workaround_cmd ? `<h3 style="margin-bottom:6px;color:#fff;">CLI Workaround</h3><pre>${escapeHtml(patch.workaround_cmd)}</pre>` : ""}
    ${patch.source_url ? `<p style="font-size:13px;">Reference: <a href="${escapeHtml(patch.source_url)}" rel="nofollow noopener" target="_blank">${escapeHtml(patch.source_url)}</a></p>` : ""}
  </div>
  <div class="card">
    <h2 style="margin-top:0;font-size:17px;color:#fff;">Automate via AI Agent / CI (MCP &amp; REST)</h2>
    <pre>curl -X POST ${escapeHtml(baseUrl)}/v1/resolve \\
  -H "Content-Type: application/json" \\
  -d '{"ecosystem":"${escapeHtml(patch.ecosystem)}","package_name":"${escapeHtml(patch.package_name)}","error_message":"${escapeHtml(patch.error_pattern.slice(0, 120))}"}'</pre>
    <div>
      ${env.STRIPE_PAYMENT_LINK ? `<a class="btn" href="${escapeHtml(env.STRIPE_PAYMENT_LINK)}">Get Pro API Key</a>` : ""}
      ${env.RAPIDAPI_LISTING_URL ? `<a class="btn" style="background:#0f766e;" href="${escapeHtml(env.RAPIDAPI_LISTING_URL)}">Subscribe on RapidAPI</a>` : ""}
      <a class="btn" style="background:#334155;" href="/#connect">Connect via MCP</a>
    </div>
  </div>
</div>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}

export async function renderSitemapXml(env: Env): Promise<Response> {
  const baseUrl = (env.PUBLIC_BASE_URL || "https://example.workers.dev").replace(/\/$/, "");
  const rows = await env.DB.prepare(
    "SELECT ecosystem, slug, fingerprint, updated_at FROM error_patches WHERE verified = 1 ORDER BY hit_count DESC LIMIT 1000"
  ).all<Pick<ErrorPatchRow, "ecosystem" | "slug" | "fingerprint" | "updated_at">>();

  const urls = [
    `<url><loc>${escapeHtml(baseUrl)}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`,
  ];
  for (const r of rows.results || []) {
    const slug = r.slug || r.fingerprint;
    const lastmod = r.updated_at ? new Date(r.updated_at * 1000).toISOString().slice(0, 10) : "";
    urls.push(
      `<url><loc>${escapeHtml(baseUrl)}/fixes/${encodeURIComponent(r.ecosystem)}/${encodeURIComponent(slug)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}<changefreq>weekly</changefreq><priority>0.8</priority></url>`
    );
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=600",
    },
  });
}

export async function renderCheckoutSuccessPage(env: Env, sessionId: string): Promise<Response> {
  const cleanSessionId = sessionId.trim();
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

  if (!cleanSessionId) {
    return new Response("Missing session_id", { status: 400 });
  }

  let keyRow = await env.DB.prepare(
    "SELECT api_key, owner_email, plan, monthly_limit, active FROM api_keys WHERE stripe_checkout_session_id = ? LIMIT 1"
  )
    .bind(cleanSessionId)
    .first<{ api_key: string; owner_email: string; plan: string; monthly_limit: number; active: number }>();

  // Webhook遅延時の即時フォールバック：STRIPE_SECRET_KEY があれば Stripe API へ直接照会して即時プロビジョニング
  if (!keyRow && env.STRIPE_SECRET_KEY) {
    try {
      const sRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(cleanSessionId)}`, {
        headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
      });
      if (sRes.ok) {
        const session = (await sRes.json()) as {
          id?: string;
          payment_status?: string;
          customer?: string;
          subscription?: string;
          customer_email?: string;
          customer_details?: { email?: string };
        };
        if (session.payment_status === "paid") {
          const newKey = generateSecureKey("eto_pro_");
          const email = session.customer_details?.email || session.customer_email || "";
          const nowSec = Math.floor(Date.now() / 1000);
          await env.DB.prepare(
            `INSERT OR IGNORE INTO api_keys (
              api_key, owner_email, plan, monthly_limit, usage_count, period_start,
              stripe_customer_id, stripe_subscription_id, stripe_checkout_session_id, active, created_at
            ) VALUES (?, ?, 'pro', 50000, 0, ?, ?, ?, ?, 1, ?)`
          )
            .bind(
              newKey,
              email,
              nowSec,
              String(session.customer || ""),
              String(session.subscription || ""),
              cleanSessionId,
              nowSec
            )
            .run();

          keyRow = await env.DB.prepare(
            "SELECT api_key, owner_email, plan, monthly_limit, active FROM api_keys WHERE stripe_checkout_session_id = ? LIMIT 1"
          )
            .bind(cleanSessionId)
            .first<{ api_key: string; owner_email: string; plan: string; monthly_limit: number; active: number }>();
        }
      }
    } catch {
      // Fall back to polling screen
    }
  }

  if (!keyRow) {
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Activating API Key...</title></head>
      <body style="font-family:system-ui;background:#020617;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;">
      <div style="background:#0f172a;border:1px solid #1e293b;padding:28px;border-radius:12px;max-width:480px;text-align:center;">
        <h2>Payment confirmed — activating your Pro API Key...</h2>
        <p style="color:#94a3b8;">Waiting for Stripe webhook confirmation. This page refreshes automatically every 3 seconds.</p>
      </div></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your Pro API Key — ${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")}</title>
  <style>
    body{font-family:system-ui,sans-serif;background:#020617;color:#e2e8f0;margin:0;padding:32px 20px;}
    .card{max-width:720px;margin:0 auto;background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:24px;}
    pre{background:#020617;border:1px solid #334155;padding:14px;border-radius:8px;color:#38bdf8;overflow-x:auto;}
    button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;}
  </style></head>
  <body><div class="card">
    <h1 style="margin-top:0;color:#fff;">⚡ Your Pro API Key is Ready</h1>
    <p style="color:#94a3b8;">Plan: <strong>${escapeHtml(keyRow.plan)}</strong> (${keyRow.monthly_limit.toLocaleString()} calls / 30 days) · Save this key securely:</p>
    <pre id="k">${escapeHtml(keyRow.api_key)}</pre>
    <button onclick="navigator.clipboard.writeText(document.getElementById('k').textContent)">Copy API Key</button>
    <h3 style="margin-top:22px;color:#fff;">MCP Configuration</h3>
    <pre>{
  "mcpServers": {
    "error-tax-oracle": {
      "url": "${escapeHtml(baseUrl)}/mcp",
      "headers": { "X-API-Key": "${escapeHtml(keyRow.api_key)}" }
    }
  }
}</pre>
    <p><a href="/" style="color:#38bdf8;">Return to Oracle Home</a></p>
  </div></body></html>`;

  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function renderAdminDashboard(env: Env): Promise<Response> {
  const [patchCnt, lifecycleRows, railRows, queueRows, logRows] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) as cnt FROM error_patches").first<{ cnt: number }>(),
    env.DB.prepare(
      "SELECT lifecycle, verified, COUNT(*) as cnt, COALESCE(SUM(hit_count), 0) as hits FROM error_patches GROUP BY lifecycle, verified"
    ).all<{ lifecycle: string; verified: number; cnt: number; hits: number }>(),
    env.DB.prepare(
      "SELECT rail, COUNT(*) as calls, SUM(matched) as hits, COALESCE(SUM(tokens_saved),0) as saved FROM billing_events GROUP BY rail"
    ).all<{ rail: string; calls: number; hits: number; saved: number }>(),
    env.DB.prepare(
      "SELECT * FROM unknown_error_queue ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, demand_count DESC, last_seen_at DESC LIMIT 30"
    ).all<QueueRow>(),
    env.DB.prepare("SELECT * FROM harvest_logs ORDER BY created_at DESC LIMIT 12").all<{
      source: string;
      inserted_count: number;
      resolved_queue_count: number;
      note: string;
      created_at: number;
    }>(),
  ]);

  const lifecycleHtml = (lifecycleRows.results || [])
    .map(
      (r) =>
        `<tr><td><strong>${escapeHtml(r.lifecycle)}</strong> (verified=${r.verified})</td><td>${r.cnt}</td><td>${r.hits}</td></tr>`
    )
    .join("");

  const railHtml = (railRows.results || [])
    .map(
      (r) => `<tr><td><strong>${escapeHtml(r.rail)}</strong></td><td>${r.calls}</td><td>${r.hits}</td><td>${r.saved.toLocaleString()}</td></tr>`
    )
    .join("");

  const queueHtml = (queueRows.results || [])
    .map(
      (q) => `<tr>
        <td><strong>${q.demand_count}</strong> (u:${q.unique_callers || 1})</td>
        <td>${escapeHtml(q.status)} (try:${q.attempt_count || 0})</td>
        <td>${escapeHtml(q.ecosystem)} / ${escapeHtml(q.package_name)}</td>
        <td style="font-size:12px;">${escapeHtml(q.normalized_error.slice(0, 110))}</td>
        <td>${formatJst(q.last_seen_at)}</td>
      </tr>`
    )
    .join("");

  const logHtml = (logRows.results || [])
    .map(
      (l) => `<tr><td>${formatJst(l.created_at)}</td><td>${escapeHtml(l.source)}</td><td>+${l.inserted_count} / Q:${l.resolved_queue_count}</td><td style="font-size:12px;">${escapeHtml(l.note)}</td></tr>`
    )
    .join("");

  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>ErrorTax Oracle 管理画面</title>
  <style>
    body{font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:20px;}
    .wrap{max-width:1100px;margin:0 auto;}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:16px;}
    table{width:100%;border-collapse:collapse;font-size:13px;}
    th,td{text-align:left;padding:8px;border-bottom:1px solid #e2e8f0;}
    button,.btn{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:8px 14px;font-weight:700;cursor:pointer;text-decoration:none;font-size:13px;}
  </style></head>
  <body><div class="wrap">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:16px;">
      <h1 style="margin:0;font-size:21px;">ErrorTax Oracle 無人稼働モニター（パッチ総数: ${patchCnt?.cnt || 0}）</h1>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <a href="/" class="btn" style="background:#334155;">公開ページ</a>
        <a href="/sitemap.xml" class="btn" style="background:#0f766e;">Sitemap</a>
        <form method="POST" action="/admin/harvest" style="margin:0;"><button type="submit">今すぐ無人採取＆淘汰を実行</button></form>
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">進化ライフサイクル（量産・昇格・淘汰状況）</h2>
      <table><thead><tr><th>状態</th><th>パッチ数</th><th>累計ヒット</th></tr></thead>
      <tbody>${lifecycleHtml || "<tr><td colspan='3'>データなし</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">課金レール別テレメトリ</h2>
      <table><thead><tr><th>課金レール</th><th>コール数</th><th>解決ヒット</th><th>節約トークン総数</th></tr></thead>
      <tbody>${railHtml || "<tr><td colspan='4'>まだアクセスはありません。</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">自己増殖キュー（未知エラー需要・リトライ状態）</h2>
      <table><thead><tr><th>需要</th><th>状態</th><th>対象</th><th>正規化エラー</th><th>最終検知</th></tr></thead>
      <tbody>${queueHtml || "<tr><td colspan='5'>キューは空です。</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">自動採取・淘汰（Cron / GitHub Actions）ログ</h2>
      <table><thead><tr><th>日時(JST)</th><th>ソース</th><th>追加 / キュー解決</th><th>詳細</th></tr></thead>
      <tbody>${logHtml || "<tr><td colspan='4'>ログなし</td></tr>"}</tbody></table>
    </div>
  </div></body></html>`;

  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

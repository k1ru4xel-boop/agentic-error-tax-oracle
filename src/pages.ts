import { Env, QueueRow } from "./types";
import { escapeHtml, formatJst } from "./utils";

export async function renderLandingPage(env: Env): Promise<Response> {
  const [patchCnt, hitStats, railStats] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) as cnt FROM error_patches WHERE verified = 1").first<{ cnt: number }>(),
    env.DB.prepare(
      "SELECT COUNT(*) as total_calls, COALESCE(SUM(tokens_saved), 0) as total_tokens FROM billing_events"
    ).first<{ total_calls: number; total_tokens: number }>(),
    env.DB.prepare(
      "SELECT ecosystem, COUNT(*) as cnt FROM error_patches WHERE verified = 1 GROUP BY ecosystem ORDER BY cnt DESC"
    ).all<{ ecosystem: string; cnt: number }>(),
  ]);

  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const ecoBadges = (railStats.results || [])
    .map((r) => `<span class="badge">${escapeHtml(r.ecosystem)}: ${r.cnt}</span>`)
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")} — Deterministic Error Patch API & MCP for AI Agents</title>
<meta name="description" content="Stop burning 5,000+ LLM tokens retrying library breaking changes and undocumented API errors. Instant verified JSON code patches via REST, MCP, and RapidAPI.">
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #020617; color: #e2e8f0; margin: 0; line-height: 1.6; }
  .wrap { max-width: 920px; margin: 0 auto; padding: 32px 20px 60px; }
  .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 22px; margin-bottom: 18px; }
  .kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin: 18px 0; }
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
      <a href="/v1/stats">Live Stats</a>
    </div>
  </div>

  <div class="card">
    <h1 style="margin:0 0 8px;font-size:26px;color:#fff;">Token-Arbitrage Error Resolution Oracle for Autonomous AI Agents</h1>
    <p class="muted" style="margin:0 0 12px;">AI coding agents waste $0.15–$0.50 in retry tokens on breaking library changes & Japanese API quirks. Query one verified deterministic patch in 15ms for $${escapeHtml(env.PRICE_PER_CALL_USD || "0.03")}.</p>
    <div>${ecoBadges}</div>
    <div class="kpi">
      <div class="card" style="margin:0;"><div class="muted">Verified Patches</div><div class="val">${patchCnt?.cnt || 0}</div></div>
      <div class="card" style="margin:0;"><div class="muted">Agent Calls Handled</div><div class="val">${hitStats?.total_calls || 0}</div></div>
      <div class="card" style="margin:0;"><div class="muted">Est. LLM Tokens Saved</div><div class="val">${(hitStats?.total_tokens || 0).toLocaleString()}</div></div>
    </div>
  </div>

  <div class="card">
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Live Sandbox Test (${escapeHtml(env.FREE_DAILY_QUOTA || "5")} free calls/day)</h2>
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
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Connect Your AI Agent (MCP / REST / RapidAPI)</h2>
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
  out.textContent = 'HTTP ' + res.status + '\n' + text;
});
</script>
</body>
</html>`;

  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export async function renderAdminDashboard(env: Env): Promise<Response> {
  const [patchCnt, railRows, queueRows, logRows] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) as cnt FROM error_patches").first<{ cnt: number }>(),
    env.DB.prepare(
      "SELECT rail, COUNT(*) as calls, SUM(matched) as hits, COALESCE(SUM(tokens_saved),0) as saved FROM billing_events GROUP BY rail"
    ).all<{ rail: string; calls: number; hits: number; saved: number }>(),
    env.DB.prepare(
      "SELECT * FROM unknown_error_queue ORDER BY demand_count DESC, last_seen_at DESC LIMIT 30"
    ).all<QueueRow>(),
    env.DB.prepare("SELECT * FROM harvest_logs ORDER BY created_at DESC LIMIT 12").all<{
      source: string;
      inserted_count: number;
      resolved_queue_count: number;
      note: string;
      created_at: number;
    }>(),
  ]);

  const railHtml = (railRows.results || [])
    .map(
      (r) => `<tr><td><strong>${escapeHtml(r.rail)}</strong></td><td>${r.calls}</td><td>${r.hits}</td><td>${r.saved.toLocaleString()}</td></tr>`
    )
    .join("");

  const queueHtml = (queueRows.results || [])
    .map(
      (q) => `<tr>
        <td><strong>${q.demand_count}</strong></td>
        <td>${escapeHtml(q.status)}</td>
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
    .wrap{max-width:1050px;margin:0 auto;}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:16px;}
    table{width:100%;border-collapse:collapse;font-size:13px;}
    th,td{text-align:left;padding:8px;border-bottom:1px solid #e2e8f0;}
    button,.btn{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:8px 14px;font-weight:700;cursor:pointer;text-decoration:none;font-size:13px;}
  </style></head>
  <body><div class="wrap">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:16px;">
      <h1 style="margin:0;font-size:21px;">ErrorTax Oracle 無人稼働モニター（パッチ総数: ${patchCnt?.cnt || 0}）</h1>
      <div style="display:flex;gap:8px;">
        <a href="/" class="btn" style="background:#334155;">公開ページ</a>
        <a href="/openapi.json" class="btn" style="background:#0f766e;">OpenAPI JSON</a>
        <form method="POST" action="/admin/harvest" style="margin:0;"><button type="submit">今すぐ無人採取を実行</button></form>
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">課金レール別テレメトリ</h2>
      <table><thead><tr><th>課金レール</th><th>コール数</th><th>解決ヒット</th><th>節約トークン総数</th></tr></thead>
      <tbody>${railHtml || "<tr><td colspan='4'>まだアクセスはありません。</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">自己増殖キュー（他人のAIが叩いた未知エラー・需要順）</h2>
      <table><thead><tr><th>需要</th><th>状態</th><th>対象</th><th>正規化エラー</th><th>最終検知</th></tr></thead>
      <tbody>${queueHtml || "<tr><td colspan='5'>キューは空です。</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">自動採取（Cron / GitHub Actions）ログ</h2>
      <table><thead><tr><th>日時(JST)</th><th>ソース</th><th>追加 / キュー解決</th><th>詳細</th></tr></thead>
      <tbody>${logHtml || "<tr><td colspan='4'>ログなし</td></tr>"}</tbody></table>
    </div>
  </div></body></html>`;

  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

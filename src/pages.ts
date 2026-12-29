import { readRuntimeConfig } from "./resolver";
import { PROMOTED_TOOL_CATALOG } from "./tools";
import { Env, ErrorPatchRow, ProfitStrategyRow, QueueRow, WatchRepoRow } from "./types";
import { escapeHtml, formatJst, generateSecureKey } from "./utils";

function getStripeCheckoutUrls(env: Env, baseUrl: string, source = "landing", variant = "roi_first") {
  const hasSecret = Boolean(env.STRIPE_SECRET_KEY);
  const qs = `&source=${encodeURIComponent(source)}&variant=${encodeURIComponent(variant)}`;
  const proUrl = env.STRIPE_PAYMENT_LINK || (hasSecret ? `${baseUrl}/v1/checkout/start?plan=pro&currency=usd${qs}` : "");
  const proJpyUrl =
    env.STRIPE_PAYMENT_LINK || (hasSecret ? `${baseUrl}/v1/checkout/start?plan=pro&currency=jpy${qs}` : "");
  const creditsUrl =
    env.STRIPE_CREDITS_PAYMENT_LINK ||
    (hasSecret ? `${baseUrl}/v1/checkout/start?plan=credits&currency=usd${qs}` : "");
  const creditsJpyUrl =
    env.STRIPE_CREDITS_PAYMENT_LINK ||
    (hasSecret ? `${baseUrl}/v1/checkout/start?plan=credits&currency=jpy${qs}` : "");
  return { hasSecret, proUrl, proJpyUrl, creditsUrl, creditsJpyUrl };
}

export async function renderLandingPage(env: Env): Promise<Response> {
  const [patchCnt, hitStats, ecoStats, topFixes, runtimeCfg] = await Promise.all([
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
    readRuntimeConfig(env),
  ]);

  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const activeVariant =
    runtimeCfg.ctaVariantSetting && runtimeCfg.ctaVariantSetting !== "auto"
      ? runtimeCfg.ctaVariantSetting
      : "roi_first";
  const stripe = getStripeCheckoutUrls(env, baseUrl, "landing", activeVariant);
  const freeDailyDisplay = String(runtimeCfg.freeDailyQuota);
  const proUsd = env.STRIPE_PRO_PRICE_USD || "19";
  const proJpy = Number(env.STRIPE_PRO_PRICE_JPY || "2980").toLocaleString();
  const crUsd = env.STRIPE_CREDITS_PRICE_USD || "9";
  const crJpy = Number(env.STRIPE_CREDITS_PRICE_JPY || "1500").toLocaleString();
  const crCalls = Number(env.STRIPE_CREDITS_CALLS || "500").toLocaleString();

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

  const x402Address = (env.X402_PAY_TO_ADDRESS || "").trim();

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")} — Deterministic Error Patch API, JP M2M Tools & MCP</title>
<meta name="description" content="Stop burning 5,000+ LLM tokens retrying library breaking changes and Japanese API quirks. Instant verified JSON code patches & deterministic Japanese M2M tools via REST, MCP, Stripe, x402, Apify, and RapidAPI.">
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
      <a href="/.well-known/mcp/server-card.json">MCP Card</a> ·
      <a href="/.well-known/x402">x402</a> ·
      <a href="/api/v1/catalog">Pricing API</a> ·
      <a href="/llms.txt">llms.txt</a> ·
      <a href="/sitemap.xml">Sitemap</a> ·
      <a href="/terms">Terms</a> ·
      <a href="/tokushoho">特定商取引法表記</a>
    </div>
  </div>

  <div class="card">
    <h1 style="margin:0 0 8px;font-size:26px;color:#fff;">Token-Arbitrage Error Oracle &amp; Japanese M2M Execution Engine</h1>
    <p class="muted" style="margin:0 0 12px;">AI coding agents waste $0.15–$0.50 in retry tokens on breaking library changes &amp; Japanese API quirks. Query verified deterministic patches or execute Japanese business validators in &lt;15ms for $${escapeHtml(env.PRICE_PER_CALL_USD || "0.03")} (No-Cure-No-Pay: misses do not consume quota or settle x402 USDC).</p>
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
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Live Sandbox Test (${escapeHtml(freeDailyDisplay)} free hits/day · misses free)</h2>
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
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Connect Your AI Agent &amp; Upgrade Rails</h2>
    <p class="muted">Add directly to Claude Desktop, Cursor, Windsurf, or any MCP-compatible autonomous agent (Streamable HTTP or zero-dep stdio via <code>npx</code>):</p>
    <pre>{
  "mcpServers": {
    "error-tax-oracle": {
      "url": "${escapeHtml(baseUrl)}/mcp",
      "headers": { "X-API-Key": "YOUR_API_KEY_OR_OMIT_FOR_FREE_TIER" }
    }
  }
}</pre>
    <details style="margin:10px 0 14px;">
      <summary class="muted" style="cursor:pointer;color:#7dd3fc;">Using a stdio-only MCP client? Click for npx config &amp; dependency audit CLI</summary>
      <pre style="margin-top:8px;">{
  "mcpServers": {
    "error-tax-oracle": {
      "command": "npx",
      "args": ["--yes", "github:k1ru4xel-boop/agentic-error-tax-oracle", "mcp"],
      "env": { "ORACLE_API_KEY": "OPTIONAL_PRO_OR_CREDITS_KEY" }
    }
  }
}</pre>
    </details>
    <div style="display:flex;gap:10px;flex-wrap:wrap;">
      ${stripe.creditsUrl ? `<a class="btn" style="background:#0284c7;" href="${escapeHtml(stripe.creditsUrl)}">${escapeHtml(crCalls)} Credits Pack ($${escapeHtml(crUsd)} / ¥${escapeHtml(crJpy)})</a>` : ""}
      ${stripe.proUrl ? `<a class="btn" style="background:#635bff;" href="${escapeHtml(stripe.proUrl)}">Pro 50,000/mo ($${escapeHtml(proUsd)}/mo)</a>` : ""}
      ${stripe.hasSecret && !env.STRIPE_PAYMENT_LINK ? `<a class="btn" style="background:#4f46e5;" href="${escapeHtml(stripe.proJpyUrl)}">Pro 月額プラン (¥${escapeHtml(proJpy)}/月)</a>` : ""}
      ${env.APIFY_ACTOR_URL ? `<a class="btn" style="background:#0f766e;" href="${escapeHtml(env.APIFY_ACTOR_URL)}" target="_blank">Run on Apify Store</a>` : ""}
      ${env.RAPIDAPI_LISTING_URL ? `<a class="btn" href="${escapeHtml(env.RAPIDAPI_LISTING_URL)}" target="_blank">Subscribe on RapidAPI</a>` : ""}
    </div>
    ${
      x402Address
        ? `<div style="margin-top:14px;padding:12px;border:1px solid #1e293b;border-radius:8px;background:#020617;">
            <strong style="color:#38bdf8;font-size:13px;">⚡ x402 Autonomic Machine Payment Enabled (v1 &amp; v2)</strong>
            <div class="muted" style="font-size:12px;">Network: <code>${escapeHtml(env.X402_NETWORK || "base")}</code> · Asset: USDC · Price: $${escapeHtml(env.PRICE_PER_CALL_USD || "0.03")}/cure · Headers: <code>PAYMENT-SIGNATURE</code> / <code>X-PAYMENT</code> · Manifest: <a href="/.well-known/x402">/.well-known/x402</a></div>
          </div>`
        : ""
    }
    <div style="margin-top:16px;padding-top:14px;border-top:1px solid #1e293b;">
      <strong style="font-size:14px;color:#fff;">Check Quota / Recover Key (via Session ID or Email) / Manage Billing</strong>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px;">
        <input id="keyCheckInput" placeholder="eto_pro_... / cs_live_... / purchase email" style="flex:1;min-width:220px;margin-top:0;">
        <button id="checkKeyBtn" style="margin-top:0;background:#334155;">Check Usage</button>
        <button id="recoverKeyBtn" style="margin-top:0;background:#0369a1;">Recover Key</button>
        ${stripe.hasSecret ? `<button id="portalBtn" style="margin-top:0;background:#475569;">Manage Billing</button>` : ""}
      </div>
      <pre id="keyCheckOut" style="display:none;margin-top:10px;"></pre>
    </div>
  </div>

  <div class="card">
    <h2 style="margin-top:0;font-size:18px;color:#fff;">Verified Error Fix Catalog (Programmatic Index)</h2>
    <ul style="margin:0;padding-left:18px;font-size:13.5px;">${fixLinks || "<li class='muted'>No fixes indexed yet.</li>"}</ul>
  </div>

  <div class="card" style="padding:16px 22px;">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;font-size:13px;">
      <span class="muted">Plans: Pro ¥${escapeHtml(proJpy)}/月 ($${escapeHtml(proUsd)}/mo, 50,000 calls) · Credits Pack ¥${escapeHtml(crJpy)} ($${escapeHtml(crUsd)}, ${escapeHtml(crCalls)} calls) · Free ${escapeHtml(freeDailyDisplay)} hits/day</span>
      <span><a href="/tokushoho">特定商取引法に基づく表示</a> · <a href="/terms">Terms &amp; Privacy</a></span>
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
  out.textContent = 'HTTP ' + res.status + '\\n' + text;
});
document.getElementById('checkKeyBtn').addEventListener('click', async () => {
  const key = document.getElementById('keyCheckInput').value.trim();
  const out = document.getElementById('keyCheckOut');
  out.style.display = 'block';
  if (!key) { out.textContent = 'Enter your eto_pro_... or eto_crd_... API key first.'; return; }
  const res = await fetch('/v1/keys/usage', { headers: { 'X-API-Key': key } });
  out.textContent = await res.text();
});
document.getElementById('recoverKeyBtn').addEventListener('click', async () => {
  const val = document.getElementById('keyCheckInput').value.trim();
  const out = document.getElementById('keyCheckOut');
  out.style.display = 'block';
  if (!val) { out.textContent = 'Enter your Stripe Checkout session_id (cs_live_...) or purchase email.'; return; }
  const payload = val.includes('@') ? { email: val } : { session_id: val };
  const res = await fetch('/v1/keys/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  out.textContent = await res.text();
});
const portalBtn = document.getElementById('portalBtn');
if (portalBtn) {
  portalBtn.addEventListener('click', async () => {
    const key = document.getElementById('keyCheckInput').value.trim();
    const out = document.getElementById('keyCheckOut');
    out.style.display = 'block';
    if (!key) { out.textContent = 'Enter your Stripe Pro API key to open Customer Portal.'; return; }
    const res = await fetch('/v1/billing/portal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key })
    });
    const j = await res.json();
    if (j.url) { location.href = j.url; } else { out.textContent = JSON.stringify(j, null, 2); }
  });
}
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
  const stripe = getStripeCheckoutUrls(env, baseUrl, "fix_page", "roi_first");
  const canonical = `${baseUrl}/fixes/${encodeURIComponent(patch.ecosystem)}/${encodeURIComponent(patch.slug || patch.fingerprint)}`;
  const title = `Fix ${patch.package_name} ${patch.error_code || patch.error_pattern.slice(0, 48)} — ErrorTax Oracle`;
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: title,
    description: patch.fix_summary,
    proficiencyLevel: "Expert",
    url: canonical,
    about: {
      "@type": "SoftwareApplication",
      name: patch.package_name,
      softwareVersion: patch.version_range,
    },
  }).replace(/</g, "\\u003c");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(patch.fix_summary)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<script type="application/ld+json">${jsonLd}</script>
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; background: #020617; color: #e2e8f0; margin: 0; line-height: 1.6; }
  .wrap { max-width: 860px; margin: 0 auto; padding: 32px 20px 60px; }
  .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 22px; margin-bottom: 16px; }
  pre { background: #020617; border: 1px solid #1e293b; padding: 14px; border-radius: 8px; overflow-x: auto; font-size: 13px; color: #a5f3fc; }
  .badge { display: inline-block; background: #1e293b; color: #7dd3fc; border: 1px solid #334155; padding: 2px 10px; border-radius: 999px; font-size: 12px; margin-right: 6px; }
  a { color: #38bdf8; }
  .btn { display: inline-block; background: #2563eb; color: #fff; text-decoration: none; padding: 10px 16px; border-radius: 8px; font-weight: 700; font-size: 13px; margin-right: 8px; margin-top: 8px; }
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
      ${stripe.creditsUrl ? `<a class="btn" style="background:#0284c7;" href="${escapeHtml(stripe.creditsUrl)}">Buy 500 Credits Pack ($9)</a>` : ""}
      ${stripe.proUrl ? `<a class="btn" style="background:#635bff;" href="${escapeHtml(stripe.proUrl)}">Get Pro API Key</a>` : ""}
      ${env.APIFY_ACTOR_URL ? `<a class="btn" style="background:#0f766e;" href="${escapeHtml(env.APIFY_ACTOR_URL)}">Run on Apify</a>` : ""}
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
    `<url><loc>${escapeHtml(baseUrl)}/tokushoho</loc><changefreq>monthly</changefreq><priority>0.5</priority></url>`,
    `<url><loc>${escapeHtml(baseUrl)}/terms</loc><changefreq>monthly</changefreq><priority>0.5</priority></url>`,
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

export function renderTokushohoPage(env: Env): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const name = env.ORACLE_NAME || "ErrorTax Oracle";
  const seller = env.TOKUSHOHO_SELLER || `${name} 運営事務局（ご請求があった場合、遅滞なく開示いたします）`;
  const address = env.TOKUSHOHO_ADDRESS || "ご請求があった場合は遅滞なく開示いたします";
  const phone = env.TOKUSHOHO_PHONE || "ご請求があった場合は遅滞なく開示いたします";
  const email = env.TOKUSHOHO_EMAIL || "https://github.com/k1ru4xel-boop/agentic-error-tax-oracle/issues";
  const proJpy = Number(env.STRIPE_PRO_PRICE_JPY || "2980").toLocaleString();
  const proUsd = env.STRIPE_PRO_PRICE_USD || "19";
  const crJpy = Number(env.STRIPE_CREDITS_PRICE_JPY || "1500").toLocaleString();
  const crUsd = env.STRIPE_CREDITS_PRICE_USD || "9";
  const crCalls = Number(env.STRIPE_CREDITS_CALLS || "500").toLocaleString();

  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>特定商取引法に基づく表示 — ${escapeHtml(name)}</title>
  <style>
    body{font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#020617;color:#e2e8f0;margin:0;line-height:1.65;padding:28px 18px 60px;}
    .wrap{max-width:860px;margin:0 auto;}
    .card{background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:22px;}
    table{width:100%;border-collapse:collapse;font-size:14px;}
    th,td{text-align:left;vertical-align:top;padding:12px 10px;border-bottom:1px solid #1e293b;}
    th{width:30%;color:#94a3b8;font-weight:600;}
    a{color:#38bdf8;}
  </style></head>
  <body><div class="wrap">
    <p><a href="/">← ${escapeHtml(name)} トップへ戻る</a></p>
    <div class="card">
      <h1 style="margin-top:0;font-size:22px;color:#fff;">特定商取引法に基づく表示</h1>
      <table>
        <tbody>
          <tr><th>販売サービス名</th><td>${escapeHtml(name)}（API / MCP 開発者支援デジタルサービス）</td></tr>
          <tr><th>事業者・運営責任者</th><td>${escapeHtml(seller)}</td></tr>
          <tr><th>所在地</th><td>${escapeHtml(address)}</td></tr>
          <tr><th>電話番号</th><td>${escapeHtml(phone)}</td></tr>
          <tr><th>お問い合わせ窓口</th><td>${escapeHtml(email)}</td></tr>
          <tr><th>サービスURL</th><td><a href="${escapeHtml(baseUrl)}/">${escapeHtml(baseUrl)}/</a></td></tr>
          <tr><th>販売価格（税込）</th><td>
            ・Pro 月額プラン：¥${escapeHtml(proJpy)} / 月（または \$${escapeHtml(proUsd)} USD / 月、月間 50,000 解決コール）<br>
            ・Credits パック（買い切り）：¥${escapeHtml(crJpy)}（または \$${escapeHtml(crUsd)} USD、${escapeHtml(crCalls)} 解決コール）<br>
            ・従量決済（x402）：\$${escapeHtml(env.PRICE_PER_CALL_USD || "0.03")} USDC / 解決成功
          </td></tr>
          <tr><th>商品代金以外の必要料金</th><td>インターネット接続料金、通信料金、および暗号資産送金時のネットワーク手数料等はお客様のご負担となります。</td></tr>
          <tr><th>お支払い方法・時期</th><td>クレジットカード決済（Stripe Checkout）：購入申込確定時にお支払いが確定します。月額プランは以後30日ごとに自動更新されます。</td></tr>
          <tr><th>役務の提供時期</th><td>決済完了後、即時に決済完了画面・Webhook 経由で API キーを発行し、直ちにご利用いただけます。</td></tr>
          <tr><th>返品・キャンセル・解約</th><td>デジタルコンテンツおよび API クォータの性質上、決済完了後の返品・返金はお受けしておりません。月額サブスクリプションはトップページの「Manage Billing」または Stripe Customer Portal から次回更新日前いつでも解約可能で、解約手数料はかかりません。</td></tr>
          <tr><th>動作環境</th><td>HTTPS 通信が可能な REST API クライアント、または Streamable HTTP 対応の MCP クライアント。</td></tr>
        </tbody>
      </table>
    </div>
  </div></body></html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

export function renderTermsPage(env: Env): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const name = env.ORACLE_NAME || "ErrorTax Oracle";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Terms of Service &amp; Privacy — ${escapeHtml(name)}</title>
  <style>
    body{font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#020617;color:#e2e8f0;margin:0;line-height:1.65;padding:28px 18px 60px;}
    .wrap{max-width:860px;margin:0 auto;}
    .card{background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:22px;margin-bottom:16px;}
    a{color:#38bdf8;}
  </style></head>
  <body><div class="wrap">
    <p><a href="/">← Back to ${escapeHtml(name)}</a> · <a href="/tokushoho">特定商取引法に基づく表示</a></p>
    <div class="card">
      <h1 style="margin-top:0;color:#fff;font-size:22px;">Terms of Service &amp; Privacy Policy</h1>
      <p><strong>1. Service Description:</strong> ${escapeHtml(name)} (<a href="${escapeHtml(baseUrl)}/">${escapeHtml(baseUrl)}/</a>) provides deterministic software error-resolution patches and Japanese developer utility execution tools via REST API and MCP (Model Context Protocol).</p>
      <p><strong>2. No-Cure-No-Pay Billing &amp; Cancellation:</strong> Cache misses do not consume Pro monthly quotas, prepaid Credit packs, or settle x402 authorizations. Monthly Pro subscriptions can be canceled anytime before the next billing cycle via Billing Portal; digital API keys/credits are non-refundable once issued.</p>
      <p><strong>3. Privacy &amp; Telemetry:</strong> Request IPs are stored strictly as daily salted SHA-256 hashes for rate limiting. Stripe payments are processed directly by Stripe, Inc.; card numbers never touch our servers. Error snippets that miss the index may be sanitized and queued to improve patch coverage.</p>
      <p><strong>4. Disclaimer:</strong> Patches and tool outputs are provided "as-is"; verify changes in staging or CI before deploying to production.</p>
    </div>
  </div></body></html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600" },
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
          mode?: string;
          payment_status?: string;
          customer?: string;
          subscription?: string;
          customer_email?: string;
          customer_details?: { email?: string };
          metadata?: { plan?: string; calls?: string };
        };
        if (session.payment_status === "paid") {
          const isCredits = session.mode === "payment" || session.metadata?.plan === "credits";
          const plan = isCredits ? "credits" : session.metadata?.plan || "pro";
          const defaultLimit = isCredits ? Number(env.STRIPE_CREDITS_CALLS || "500") : 50000;
          const limit = Math.max(10, Number(session.metadata?.calls || defaultLimit));
          const newKey = generateSecureKey(isCredits ? "eto_crd_" : "eto_pro_");
          const email = session.customer_details?.email || session.customer_email || "";
          const nowSec = Math.floor(Date.now() / 1000);
          await env.DB.prepare(
            `INSERT OR IGNORE INTO api_keys (
              api_key, owner_email, plan, monthly_limit, usage_count, period_start,
              stripe_customer_id, stripe_subscription_id, stripe_checkout_session_id, active, created_at
            ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?)`
          )
            .bind(
              newKey,
              email,
              plan,
              limit,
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
        <h2>Payment confirmed — activating your API Key...</h2>
        <p style="color:#94a3b8;">Waiting for Stripe confirmation. This page refreshes automatically every 3 seconds.</p>
      </div></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }

  const quotaDesc =
    keyRow.plan === "credits"
      ? `${keyRow.monthly_limit.toLocaleString()} prepaid calls (never expires on 30-day cycle)`
      : `${keyRow.monthly_limit.toLocaleString()} calls / 30 days`;

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your API Key — ${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")}</title>
  <style>
    body{font-family:system-ui,sans-serif;background:#020617;color:#e2e8f0;margin:0;padding:32px 20px;}
    .card{max-width:720px;margin:0 auto;background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:24px;}
    pre{background:#020617;border:1px solid #334155;padding:14px;border-radius:8px;color:#38bdf8;overflow-x:auto;}
    button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;}
  </style></head>
  <body><div class="card">
    <h1 style="margin-top:0;color:#fff;">⚡ Your ${keyRow.plan === "credits" ? "Credits" : "Pro"} API Key is Ready</h1>
    <p style="color:#94a3b8;">Plan: <strong>${escapeHtml(keyRow.plan)}</strong> (${escapeHtml(quotaDesc)}) · Save this key securely:</p>
    <pre id="k">${escapeHtml(keyRow.api_key)}</pre>
    <button onclick="navigator.clipboard.writeText(document.getElementById('k').textContent)">Copy API Key</button>
    <div style="margin-top:14px;padding:12px;border:1px solid #334155;border-radius:8px;background:#020617;font-size:13px;color:#cbd5e1;">
      <strong>Bookmark / Save Recovery ID:</strong> Your Stripe Session ID is <code>${escapeHtml(cleanSessionId)}</code>.<br>
      You can bookmark this page or recover your key anytime on <a href="/#connect" style="color:#38bdf8;">/#connect</a> using this Session ID.
    </div>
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

export async function renderAdminDashboard(env: Env, issuedKey = ""): Promise<Response> {
  const [
    patchCnt,
    lifecycleRows,
    railRows,
    queueRows,
    logRows,
    keyRows,
    x402Rows,
    runtimeCfg,
    watchRows,
    strategyRows,
    variantMetaRows,
  ] = await Promise.all([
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
    env.DB.prepare(
      "SELECT api_key, owner_email, plan, monthly_limit, usage_count, active, created_at FROM api_keys ORDER BY created_at DESC LIMIT 20"
    ).all<{
      api_key: string;
      owner_email: string;
      plan: string;
      monthly_limit: number;
      usage_count: number;
      active: number;
      created_at: number;
    }>(),
    env.DB.prepare(
      "SELECT payer, amount_atomic, network, tx_hash, created_at FROM x402_receipts ORDER BY created_at DESC LIMIT 15"
    ).all<{ payer: string; amount_atomic: string; network: string; tx_hash: string; created_at: number }>(),
    readRuntimeConfig(env),
    env.DB.prepare(
      "SELECT repo, ecosystem, pkg, source, patches_inserted, hit_yield, fail_streak, active, last_harvest_at, created_at FROM watch_repos ORDER BY active DESC, hit_yield DESC, patches_inserted DESC LIMIT 25"
    )
      .all<WatchRepoRow>()
      .catch(() => ({ results: [] as WatchRepoRow[] })),
    env.DB.prepare(
      "SELECT id, hypothesis, action_type, payload_json, expected_impact, status, pr_or_issue_url, metrics_snapshot, created_at FROM profit_strategies ORDER BY created_at DESC LIMIT 10"
    )
      .all<ProfitStrategyRow>()
      .catch(() => ({ results: [] as ProfitStrategyRow[] })),
    env.DB.prepare(
      "SELECT rail, meta FROM billing_events WHERE rail IN ('blocked_402', 'checkout_start', 'stripe_paid') AND meta != '' ORDER BY id DESC LIMIT 500"
    )
      .all<{ rail: string; meta: string }>()
      .catch(() => ({ results: [] as Array<{ rail: string; meta: string }> })),
  ]);

  const statusBadge = (ok: boolean, labelYes = "稼働中", labelNo = "未設定") =>
    ok
      ? `<span style="background:#dcfce7;color:#166534;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:700;">${labelYes}</span>`
      : `<span style="background:#fef3c7;color:#92400e;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:700;">${labelNo}</span>`;

  const stripeCheckoutReady = Boolean(env.STRIPE_SECRET_KEY || env.STRIPE_PAYMENT_LINK);
  const stripeWebhookReady = Boolean(env.STRIPE_WEBHOOK_SECRET);
  const apifyReady = Boolean((env.APIFY_ACTOR_URL || "").trim() && env.APIFY_PROXY_SECRET);
  const x402Ready = Boolean((env.X402_PAY_TO_ADDRESS || "").trim());
  const rapidReady = Boolean((env.RAPIDAPI_LISTING_URL || "").trim() && env.RAPIDAPI_PROXY_SECRET);

  const railMap = new Map((railRows.results || []).map((r) => [r.rail, r]));
  const pricePerCall = Number(env.PRICE_PER_CALL_USD || "0.03");
  const activeProKeys = (keyRows.results || []).filter((k) => k.active === 1 && k.plan !== "credits").length;
  const activeCreditKeys = (keyRows.results || []).filter((k) => k.active === 1 && k.plan === "credits").length;
  const x402TotalUsdc = (x402Rows.results || []).reduce((acc, r) => acc + Number(r.amount_atomic || 0) / 1_000_000, 0);
  const blocked402Calls = railMap.get("blocked_402")?.calls || 0;
  const checkoutStartCalls = railMap.get("checkout_start")?.calls || 0;
  const stripePaidCalls = railMap.get("stripe_paid")?.calls || 0;
  const checkoutCvr =
    blocked402Calls > 0 ? `${((checkoutStartCalls / blocked402Calls) * 100).toFixed(1)}%` : "0.0%";
  const paidHits =
    (railMap.get("rapidapi")?.hits || 0) +
    (railMap.get("apify")?.hits || 0) +
    (railMap.get("stripe_key")?.hits || 0) +
    (railMap.get("x402")?.hits || 0);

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

  const abStats: Record<string, { exposures: number; starts: number; paid: number }> = {
    roi_first: { exposures: 0, starts: 0, paid: 0 },
    credits_first: { exposures: 0, starts: 0, paid: 0 },
    pay_as_you_go: { exposures: 0, starts: 0, paid: 0 },
  };
  for (const row of variantMetaRows.results || []) {
    try {
      const m = JSON.parse(row.meta) as { variant?: string };
      if (!m.variant || !abStats[m.variant]) continue;
      if (row.rail === "blocked_402") abStats[m.variant].exposures++;
      else if (row.rail === "checkout_start") abStats[m.variant].starts++;
      else if (row.rail === "stripe_paid") abStats[m.variant].paid++;
    } catch {}
  }
  const abHtml = Object.entries(abStats)
    .map(([v, s]) => {
      const rate = s.exposures > 0 ? `${((s.starts / s.exposures) * 100).toFixed(1)}%` : "-";
      return `<tr><td><code>${escapeHtml(v)}</code></td><td>${s.exposures}</td><td>${s.starts}</td><td>${s.paid}</td><td>${rate}</td></tr>`;
    })
    .join("");

  const watchHtml = (watchRows.results || [])
    .map(
      (w) => `<tr>
        <td><code>${escapeHtml(w.repo)}</code></td>
        <td>${escapeHtml(w.ecosystem)} / ${escapeHtml(w.pkg)}</td>
        <td>${escapeHtml(w.source)}</td>
        <td>+${w.patches_inserted} / hit:${w.hit_yield} / fail:${w.fail_streak}</td>
        <td>${statusBadge(w.active === 1, "監視中", "淘汰済")}</td>
      </tr>`
    )
    .join("");

  const strategyHtml = (strategyRows.results || [])
    .map(
      (s) => `<tr>
        <td>${formatJst(s.created_at)}</td>
        <td>${escapeHtml(s.action_type)}</td>
        <td>${escapeHtml(s.hypothesis.slice(0, 110))}</td>
        <td>${escapeHtml(s.status)}${s.pr_or_issue_url ? ` (<a href="${escapeHtml(s.pr_or_issue_url)}" target="_blank">Link</a>)` : ""}</td>
      </tr>`
    )
    .join("");

  const keysHtml = (keyRows.results || [])
    .map((k) => {
      const masked = `${k.api_key.slice(0, 12)}…${k.api_key.slice(-4)}`;
      return `<tr>
        <td><code>${escapeHtml(masked)}</code><br><span style="color:#64748b;font-size:11px;">${escapeHtml(k.owner_email || "direct/manual")}</span></td>
        <td><strong>${escapeHtml(k.plan)}</strong></td>
        <td>${k.usage_count} / ${k.monthly_limit.toLocaleString()}</td>
        <td>${statusBadge(k.active === 1, "有効", "停止")}</td>
        <td>${formatJst(k.created_at)}</td>
        <td>
          <form method="POST" action="/admin/keys/toggle" style="margin:0;">
            <input type="hidden" name="api_key" value="${escapeHtml(k.api_key)}">
            <input type="hidden" name="active" value="${k.active === 1 ? "0" : "1"}">
            <button type="submit" style="padding:4px 8px;font-size:11px;background:${k.active === 1 ? "#dc2626" : "#16a34a"};">${k.active === 1 ? "停止" : "再開"}</button>
          </form>
        </td>
      </tr>`;
    })
    .join("");

  const x402Html = (x402Rows.results || [])
    .map((r) => {
      const usdc = (Number(r.amount_atomic || 0) / 1_000_000).toFixed(4);
      return `<tr>
        <td><code>${escapeHtml(r.payer.slice(0, 18))}</code></td>
        <td>\$${usdc} USDC</td>
        <td>${escapeHtml(r.network)}</td>
        <td><code>${escapeHtml(r.tx_hash ? r.tx_hash.slice(0, 16) + "…" : "-")}</code></td>
        <td>${formatJst(r.created_at)}</td>
      </tr>`;
    })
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
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:16px;overflow-x:auto;}
    .kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:16px;}
    .kpi .box{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:14px;}
    .kpi .num{font-size:22px;font-weight:800;color:#2563eb;}
    table{width:100%;border-collapse:collapse;font-size:13px;}
    th,td{text-align:left;padding:8px;border-bottom:1px solid #e2e8f0;}
    input,select{padding:7px 10px;border:1px solid #cbd5e1;border-radius:6px;font-size:13px;}
    button,.btn{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:8px 14px;font-weight:700;cursor:pointer;text-decoration:none;font-size:13px;}
  </style></head>
  <body><div class="wrap">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:16px;">
      <h1 style="margin:0;font-size:21px;">ErrorTax Oracle 無人稼働＆収益モニター（パッチ総数: ${patchCnt?.cnt || 0}）</h1>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <a href="/" class="btn" style="background:#334155;">公開ページ</a>
        <a href="/api/v1/catalog" class="btn" style="background:#475569;">Catalog JSON</a>
        <a href="/sitemap.xml" class="btn" style="background:#0f766e;">Sitemap</a>
        <form method="POST" action="/admin/harvest" style="margin:0;"><button type="submit">今すぐ無人採取＆淘汰を実行</button></form>
      </div>
    </div>

    ${
      issuedKey
        ? `<div class="card" style="background:#dcfce7;border-color:#16a34a;">
             <strong style="color:#166534;">新しい API キーを発行しました（今すぐコピーしてください）：</strong><br>
             <code style="font-size:15px;font-weight:700;">${escapeHtml(issuedKey)}</code>
           </div>`
        : ""
    }

    <div class="kpi">
      <div class="box"><div style="font-size:12px;color:#64748b;">有効 Stripe キー</div><div class="num">Pro ${activeProKeys} / Pack ${activeCreditKeys}</div></div>
      <div class="box"><div style="font-size:12px;color:#64748b;">x402 着金累計</div><div class="num">\$${x402TotalUsdc.toFixed(2)}</div></div>
      <div class="box"><div style="font-size:12px;color:#64748b;">有料解決コール数</div><div class="num">${paidHits} 回</div><div style="font-size:11px;color:#64748b;">従量換算約 \$${(paidHits * pricePerCall).toFixed(2)}</div></div>
      <div class="box"><div style="font-size:12px;color:#64748b;">402 → 決済開始率</div><div class="num">${blocked402Calls} → ${checkoutStartCalls}</div><div style="font-size:11px;color:#64748b;">CVR ${checkoutCvr} / Stripe成約 ${stripePaidCalls}</div></div>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">自律収益チューニング＆A/B実験状況</h2>
      <form method="POST" action="/admin/config" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
        <label style="font-size:13px;">日次無料枠 (1-20):
          <input name="free_daily_quota" type="number" min="1" max="20" value="${runtimeCfg.freeDailyQuota}" style="width:70px;">
        </label>
        <label style="font-size:13px;">CTAバリアント:
          <select name="cta_variant">
            <option value="auto" ${runtimeCfg.ctaVariantSetting === "auto" ? "selected" : ""}>auto (A/B自動最適化)</option>
            <option value="roi_first" ${runtimeCfg.ctaVariantSetting === "roi_first" ? "selected" : ""}>roi_first</option>
            <option value="credits_first" ${runtimeCfg.ctaVariantSetting === "credits_first" ? "selected" : ""}>credits_first</option>
            <option value="pay_as_you_go" ${runtimeCfg.ctaVariantSetting === "pay_as_you_go" ? "selected" : ""}>pay_as_you_go</option>
          </select>
        </label>
        <button type="submit">設定反映</button>
      </form>
      <table><thead><tr><th>CTAバリアント</th><th>402表示</th><th>Checkout遷移</th><th>Stripe決済完了</th><th>遷移率</th></tr></thead>
      <tbody>${abHtml}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">課金レール本番接続ステータス</h2>
      <table>
        <thead><tr><th>レール</th><th>用途・受取先</th><th>状態</th></tr></thead>
        <tbody>
          <tr><td><strong>Stripe Checkout（ゆうちょ直入金可）</strong></td><td>Pro月額 / 買い切りクレジットパック自動販売</td><td>${statusBadge(stripeCheckoutReady && stripeWebhookReady, "全自動稼働", stripeCheckoutReady ? "Webhook未設定" : "未設定")}</td></tr>
          <tr><td><strong>Apify Store（Wise出金対応）</strong></td><td>AI開発者マーケット集客 (Pay-Per-Event)</td><td>${statusBadge(apifyReady, "接続済み", env.APIFY_PROXY_SECRET ? "Actor URL未記入" : "未設定")}</td></tr>
          <tr><td><strong>x402（Base USDC 直決済）</strong></td><td>エージェントHTTP 402自律決済 (v1 &amp; v2)</td><td>${statusBadge(x402Ready, "稼働中", "ウォレット未設定")}</td></tr>
          <tr><td><strong>RapidAPI Hub</strong></td><td>RESTカタログ検索窓口（PayPal経由）</td><td>${statusBadge(rapidReady, "接続済み", "シークレット/URL確認")}</td></tr>
        </tbody>
      </table>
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
      <h2 style="margin-top:0;font-size:16px;">動的ターゲットOSS監視リスト（自動発見・自動淘汰）</h2>
      <table><thead><tr><th>リポジトリ</th><th>エコシステム / パッケージ</th><th>追加経路</th><th>歩留まり (追加 / Hit / 失敗)</th><th>状態</th></tr></thead>
      <tbody>${watchHtml || "<tr><td colspan='5'>初回Harvester実行時に自動初期化されます。</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">AI Profit Strategist 自律改善ログ</h2>
      <table><thead><tr><th>日時(JST)</th><th>アクション</th><th>仮説・根拠</th><th>状態</th></tr></thead>
      <tbody>${strategyHtml || "<tr><td colspan='4'>まだAI改善ログはありません。</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">API キー管理（Stripe自動発行・手動発行）</h2>
      <form method="POST" action="/admin/keys/issue" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
        <input name="owner_email" placeholder="顧客メモ/メール (任意)" style="flex:1;min-width:160px;">
        <select name="plan"><option value="pro">Pro (30日更新)</option><option value="credits">Credits (買い切り)</option><option value="enterprise">Enterprise</option></select>
        <input name="limit" type="number" value="50000" style="width:110px;">
        <button type="submit">キー手動発行</button>
      </form>
      <table><thead><tr><th>APIキー / 顧客</th><th>プラン</th><th>利用数 / 上限</th><th>状態</th><th>発行日時</th><th>操作</th></tr></thead>
      <tbody>${keysHtml || "<tr><td colspan='6'>発行済みキーはまだありません。</td></tr>"}</tbody></table>
    </div>

    <div class="card">
      <h2 style="margin-top:0;font-size:16px;">x402 決済レシート（直近15件）</h2>
      <table><thead><tr><th>支払元ウォレット</th><th>金額</th><th>ネットワーク</th><th>Tx Hash</th><th>日時(JST)</th></tr></thead>
      <tbody>${x402Html || "<tr><td colspan='5'>x402決済はまだありません。</td></tr>"}</tbody></table>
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

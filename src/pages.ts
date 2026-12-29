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

export async function renderAdminDashboard(
  env: Env,
  issuedKey = "",
  notice = "",
  detail = ""
): Promise<Response> {
  const nowSec = Math.floor(Date.now() / 1000);
  const dayAgoSec = nowSec - 86400;
  const sevenDaysAgoSec = nowSec - 6 * 86400;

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
    stats24h,
    dailyTrendRows,
    recentEventsRows,
    topPatchesRows,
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
    env.DB.prepare(
      `SELECT
        COUNT(*) as calls_24h,
        COALESCE(SUM(CASE WHEN matched = 1 THEN 1 ELSE 0 END), 0) as hits_24h,
        COALESCE(SUM(CASE WHEN rail IN ('rapidapi','apify','stripe_key','x402') AND matched = 1 THEN 1 ELSE 0 END), 0) as paid_hits_24h,
        COUNT(DISTINCT CASE WHEN caller_hash != '' THEN caller_hash END) as callers_24h
       FROM billing_events WHERE created_at >= ?`
    )
      .bind(dayAgoSec)
      .first<{ calls_24h: number; hits_24h: number; paid_hits_24h: number; callers_24h: number }>()
      .catch(() => ({ calls_24h: 0, hits_24h: 0, paid_hits_24h: 0, callers_24h: 0 })),
    env.DB.prepare(
      `SELECT
        strftime('%m/%d', created_at + 32400, 'unixepoch') as day_jst,
        COUNT(*) as total_calls,
        COALESCE(SUM(CASE WHEN rail IN ('rapidapi','apify','stripe_key','x402') AND matched = 1 THEN 1 ELSE 0 END), 0) as paid_hits,
        COALESCE(SUM(CASE WHEN rail = 'free' AND matched = 1 THEN 1 ELSE 0 END), 0) as free_hits
       FROM billing_events
       WHERE created_at >= ? AND rail IN ('free','rapidapi','apify','stripe_key','x402','blocked_402')
       GROUP BY day_jst
       ORDER BY MIN(created_at) ASC`
    )
      .bind(sevenDaysAgoSec)
      .all<{ day_jst: string; total_calls: number; paid_hits: number; free_hits: number }>()
      .catch(() => ({ results: [] as Array<{ day_jst: string; total_calls: number; paid_hits: number; free_hits: number }> })),
    env.DB.prepare(
      `SELECT
        b.rail, b.endpoint, b.caller_hash, b.fingerprint, b.matched, b.tokens_saved, b.latency_ms, b.meta, b.created_at,
        p.ecosystem, p.package_name, p.error_code, p.slug
       FROM billing_events b
       LEFT JOIN error_patches p ON p.fingerprint = b.fingerprint AND b.fingerprint != ''
       ORDER BY b.id DESC LIMIT 25`
    )
      .all<{
        rail: string;
        endpoint: string;
        caller_hash: string;
        fingerprint: string;
        matched: number;
        tokens_saved: number;
        latency_ms: number;
        meta: string;
        created_at: number;
        ecosystem: string | null;
        package_name: string | null;
        error_code: string | null;
        slug: string | null;
      }>()
      .catch(() => ({ results: [] })),
    env.DB.prepare(
      `SELECT ecosystem, slug, fingerprint, package_name, error_code, fix_summary, lifecycle, hit_count, feedback_pos, feedback_neg
       FROM error_patches WHERE verified = 1 ORDER BY hit_count DESC, feedback_pos DESC, id ASC LIMIT 10`
    )
      .all<{
        ecosystem: string;
        slug: string;
        fingerprint: string;
        package_name: string;
        error_code: string;
        fix_summary: string;
        lifecycle: string;
        hit_count: number;
        feedback_pos: number;
        feedback_neg: number;
      }>()
      .catch(() => ({ results: [] })),
  ]);

  const badge = (tone: "ok" | "warn" | "neutral" | "danger" | "info", text: string) =>
    `<span class="badge badge-${tone}">${escapeHtml(text)}</span>`;

  const statusBadge = (ok: boolean, labelYes = "稼働中", labelNo = "未設定", neutralWhenFalse = false) =>
    ok ? badge("ok", labelYes) : badge(neutralWhenFalse ? "neutral" : "warn", labelNo);

  const safeHref = (rawUrl: string): string => {
    const trimmed = String(rawUrl || "").trim();
    return /^https?:\/\//i.test(trimmed) || trimmed.startsWith("/") ? escapeHtml(trimmed) : "";
  };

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
  const totalSavedTokens = (railRows.results || []).reduce((acc, r) => acc + Number(r.saved || 0), 0);
  const pendingQueueCount = (queueRows.results || []).filter((q) => q.status === "pending").length;
  const verifiedPatchesCount = (lifecycleRows.results || [])
    .filter((r) => r.verified === 1)
    .reduce((acc, r) => acc + Number(r.cnt || 0), 0);
  const promotedPatchesCount = (lifecycleRows.results || [])
    .filter((r) => r.verified === 1 && r.lifecycle === "promoted")
    .reduce((acc, r) => acc + Number(r.cnt || 0), 0);

  const railInfo = (rail: string): { label: string; tone: "ok" | "warn" | "neutral" | "danger" | "info"; group: string } => {
    switch (rail) {
      case "rapidapi":
        return { label: "RapidAPI Hub", tone: "ok", group: "paid" };
      case "apify":
        return { label: "Apify Store", tone: "ok", group: "paid" };
      case "stripe_key":
        return { label: "Stripe APIキー", tone: "ok", group: "paid" };
      case "x402":
        return { label: "x402 (USDC)", tone: "ok", group: "paid" };
      case "free":
        return { label: "無料お試し枠", tone: "info", group: "free" };
      case "blocked_402":
        return { label: "402 決済案内", tone: "warn", group: "funnel" };
      case "checkout_start":
        return { label: "購入画面へ遷移", tone: "info", group: "funnel" };
      case "stripe_paid":
        return { label: "Stripe 購入完了", tone: "ok", group: "funnel" };
      default:
        return { label: rail || "その他", tone: "neutral", group: "other" };
    }
  };

  const endpointLabel = (ep: string): string => {
    switch (ep) {
      case "/v1/resolve":
        return "エラー解決 (REST)";
      case "/mcp":
        return "MCP ツール呼出";
      case "/v1/audit/dependencies":
        return "依存一括監査";
      case "/v1/tools/execute":
        return "日本M2M検証ツール";
      case "/v1/patches":
        return "パッチ検索";
      case "/v1/checkout/start":
        return "決済ページ起動";
      case "/v1/checkout/session":
        return "決済セッション作成";
      case "/webhook/stripe":
        return "Stripe Webhook";
      default:
        return ep || "-";
    }
  };

  const lifecycleLabel = (lc: string, verified: number): { label: string; tone: "ok" | "warn" | "neutral" | "danger" | "info"; desc: string } => {
    if (verified === 0 || lc === "dormant") {
      return { label: "淘汰・停止", tone: "danger", desc: "低評価や失敗が多いため配信停止中" };
    }
    if (lc === "promoted") {
      return { label: "エース昇格済", tone: "ok", desc: "高ヒット・高評価で最優先ヒット対象" };
    }
    if (lc === "candidate") {
      return { label: "昇格候補", tone: "info", desc: "実績蓄積中（あと数件の高評価で昇格）" };
    }
    return { label: "初期シード", tone: "neutral", desc: "標準登録済みパッチ" };
  };

  // 直近7日間 日別チャートHTML
  const trendList = dailyTrendRows.results || [];
  const maxTrendCalls = Math.max(1, ...trendList.map((d) => Number(d.total_calls || 0)));
  const trendHtml = trendList.length
    ? `<div class="trend-bars">${trendList
        .map((d) => {
          const total = Number(d.total_calls || 0);
          const paid = Number(d.paid_hits || 0);
          const free = Number(d.free_hits || 0);
          const hPct = Math.max(6, Math.round((total / maxTrendCalls) * 100));
          const paidPct = total > 0 ? Math.round((paid / total) * 100) : 0;
          return `<div class="trend-col" title="${escapeHtml(d.day_jst)}: 合計 ${total}件（有料解決 ${paid} / 無料解決 ${free}）">
            <div class="trend-num tabular">${total}</div>
            <div class="trend-track">
              <div class="trend-fill" style="height:${hPct}%;">
                ${paidPct > 0 ? `<div class="trend-paid" style="height:${paidPct}%;"></div>` : ""}
              </div>
            </div>
            <div class="trend-day tabular">${escapeHtml(d.day_jst)}</div>
          </div>`;
        })
        .join("")}</div>`
    : `<div class="empty-state">直近7日間のアクセスデータはまだありません。AIエージェントからの呼び出しが発生すると日別推移が表示されます。</div>`;

  // 直近の他AI利用アクティビティHTML
  const recentEvents = recentEventsRows.results || [];
  const activityHtml = recentEvents
    .map((ev) => {
      const rInfo = railInfo(ev.rail);
      const isHit = ev.matched === 1;
      const category =
        rInfo.group === "paid"
          ? "paid"
          : rInfo.group === "free"
            ? "free"
            : "funnel";
      const resultBadge = isHit
        ? badge("ok", "解決成功")
        : ev.rail === "blocked_402"
          ? badge("warn", "決済案内")
          : ev.rail === "checkout_start" || ev.rail === "stripe_paid"
            ? badge("info", "決済イベント")
            : badge("neutral", "未解決・登録");

      let targetDesc = "-";
      if (ev.package_name) {
        const slugOrFp = ev.slug || ev.fingerprint;
        const fixUrl = safeHref(`/fixes/${encodeURIComponent(ev.ecosystem || "node")}/${encodeURIComponent(slugOrFp)}`);
        const label = `[${ev.package_name}] ${ev.error_code || "fix"}`;
        targetDesc = fixUrl
          ? `<a href="${fixUrl}" target="_blank" class="mono-link">${escapeHtml(label)}</a>`
          : escapeHtml(label);
      } else if (ev.meta) {
        targetDesc = `<span class="sub-text">${escapeHtml(ev.meta.slice(0, 48))}</span>`;
      } else if (ev.tokens_saved > 0) {
        targetDesc = `<span class="sub-text">節約 ${Number(ev.tokens_saved).toLocaleString()} tok</span>`;
      }

      return `<tr class="activity-row" data-cat="${category}" data-hit="${isHit ? "1" : "0"}" data-search="${escapeHtml(
        `${ev.rail} ${ev.endpoint} ${ev.package_name || ""} ${ev.error_code || ""} ${ev.caller_hash || ""}`.toLowerCase()
      )}">
        <td class="tabular nowrap">${formatJst(ev.created_at)}</td>
        <td>${badge(rInfo.tone, rInfo.label)}</td>
        <td><strong>${escapeHtml(endpointLabel(ev.endpoint))}</strong><div class="sub-text mono">${escapeHtml(ev.endpoint)}</div></td>
        <td>${resultBadge}</td>
        <td>${targetDesc}</td>
        <td class="tabular">${ev.latency_ms ? `${ev.latency_ms}ms` : "-"}</td>
        <td class="mono sub-text">${escapeHtml(ev.caller_hash ? ev.caller_hash.slice(0, 10) : "-")}</td>
      </tr>`;
    })
    .join("");

  // 人気パッチTOP 10
  const topPatchesHtml = (topPatchesRows.results || [])
    .map((p, idx) => {
      const lc = lifecycleLabel(p.lifecycle, 1);
      const slugOrFp = p.slug || p.fingerprint;
      const href = safeHref(`/fixes/${encodeURIComponent(p.ecosystem)}/${encodeURIComponent(slugOrFp)}`);
      return `<tr>
        <td class="tabular"><strong>#${idx + 1}</strong></td>
        <td>
          ${badge("neutral", p.ecosystem)}
          <strong>${escapeHtml(p.package_name)}</strong>
          ${p.error_code ? `<code class="code-pill">${escapeHtml(p.error_code)}</code>` : ""}
          <div class="sub-text">${escapeHtml(p.fix_summary.slice(0, 72))}</div>
        </td>
        <td>${badge(lc.tone, lc.label)}</td>
        <td class="tabular"><strong>${Number(p.hit_count || 0).toLocaleString()}</strong> 回</td>
        <td class="tabular">👍 ${p.feedback_pos || 0} / 👎 ${p.feedback_neg || 0}</td>
        <td>${href ? `<a href="${href}" target="_blank" class="link-btn">詳細 ↗</a>` : "-"}</td>
      </tr>`;
    })
    .join("");

  const maxRailCalls = Math.max(1, ...(railRows.results || []).map((r) => Number(r.calls || 0)));
  const railHtml = (railRows.results || [])
    .map((r) => {
      const info = railInfo(r.rail);
      const pct = Math.max(4, Math.round((Number(r.calls || 0) / maxRailCalls) * 100));
      const hitRate = r.calls > 0 ? `${Math.round(((r.hits || 0) / r.calls) * 100)}%` : "0%";
      return `<tr>
        <td>${badge(info.tone, info.label)}<div class="sub-text mono">${escapeHtml(r.rail)}</div></td>
        <td class="tabular">
          <strong>${Number(r.calls || 0).toLocaleString()}</strong>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%;"></div></div>
        </td>
        <td class="tabular">${Number(r.hits || 0).toLocaleString()} (${hitRate})</td>
        <td class="tabular">${Number(r.saved || 0).toLocaleString()} tok</td>
      </tr>`;
    })
    .join("");

  const lifecycleHtml = (lifecycleRows.results || [])
    .map((r) => {
      const lc = lifecycleLabel(r.lifecycle, r.verified);
      return `<tr>
        <td>${badge(lc.tone, lc.label)}<div class="sub-text">${escapeHtml(lc.desc)}</div></td>
        <td class="tabular"><strong>${Number(r.cnt || 0).toLocaleString()}</strong> 件</td>
        <td class="tabular">${Number(r.hits || 0).toLocaleString()} 回</td>
      </tr>`;
    })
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
  const abLabels: Record<string, string> = {
    roi_first: "コスト節約額強調 (roi_first)",
    credits_first: "買い切りパック強調 (credits_first)",
    pay_as_you_go: "従量課金強調 (pay_as_you_go)",
  };
  const abHtml = Object.entries(abStats)
    .map(([v, s]) => {
      const rate = s.exposures > 0 ? `${((s.starts / s.exposures) * 100).toFixed(1)}%` : "-";
      return `<tr>
        <td><strong>${escapeHtml(abLabels[v] || v)}</strong></td>
        <td class="tabular">${s.exposures}</td>
        <td class="tabular">${s.starts}</td>
        <td class="tabular">${s.paid}</td>
        <td class="tabular"><strong>${rate}</strong></td>
      </tr>`;
    })
    .join("");

  const watchHtml = (watchRows.results || [])
    .map(
      (w) => `<tr>
        <td><code class="code-pill">${escapeHtml(w.repo)}</code></td>
        <td>${badge("neutral", w.ecosystem)} ${escapeHtml(w.pkg)}</td>
        <td class="sub-text">${escapeHtml(w.source)}</td>
        <td class="tabular">+${w.patches_inserted} / hit:${w.hit_yield} / fail:${w.fail_streak}</td>
        <td>${statusBadge(w.active === 1, "監視中", "淘汰済", true)}</td>
      </tr>`
    )
    .join("");

  const strategyHtml = (strategyRows.results || [])
    .map((s) => {
      const linkHref = s.pr_or_issue_url ? safeHref(s.pr_or_issue_url) : "";
      const stTone = s.status === "applied" ? "ok" : s.status === "rejected" ? "danger" : "info";
      return `<tr>
        <td class="tabular nowrap">${formatJst(s.created_at)}</td>
        <td>${badge("neutral", s.action_type)}</td>
        <td>${escapeHtml(s.hypothesis.slice(0, 120))}</td>
        <td>${badge(stTone, s.status)}${linkHref ? ` <a href="${linkHref}" target="_blank" class="link-btn">詳細 ↗</a>` : ""}</td>
      </tr>`;
    })
    .join("");

  const keysHtml = (keyRows.results || [])
    .map((k) => {
      const masked = `${k.api_key.slice(0, 12)}…${k.api_key.slice(-4)}`;
      const limitNum = Math.max(1, Number(k.monthly_limit || 1));
      const usagePct = Math.min(100, Math.round((Number(k.usage_count || 0) / limitNum) * 100));
      return `<tr class="key-row" data-search="${escapeHtml(`${masked} ${k.owner_email || ""} ${k.plan}`.toLowerCase())}">
        <td><code class="code-pill">${escapeHtml(masked)}</code><div class="sub-text">${escapeHtml(k.owner_email || "直販/手動発行")}</div></td>
        <td>${badge(k.plan === "credits" ? "info" : "neutral", k.plan)}</td>
        <td class="tabular">
          ${Number(k.usage_count || 0).toLocaleString()} / ${limitNum.toLocaleString()} (${usagePct}%)
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, usagePct)}%;"></div></div>
        </td>
        <td>${statusBadge(k.active === 1, "有効", "停止中")}</td>
        <td class="tabular nowrap">${formatJst(k.created_at)}</td>
        <td>
          <form method="POST" action="/admin/keys/toggle" class="inline-form" onsubmit="return confirm('このAPIキーの有効/停止を切り替えますか？');">
            <input type="hidden" name="api_key" value="${escapeHtml(k.api_key)}">
            <input type="hidden" name="active" value="${k.active === 1 ? "0" : "1"}">
            <button type="submit" class="btn-sm ${k.active === 1 ? "btn-danger" : "btn-ok"}">${k.active === 1 ? "停止する" : "再開する"}</button>
          </form>
        </td>
      </tr>`;
    })
    .join("");

  const x402Html = (x402Rows.results || [])
    .map((r) => {
      const usdc = (Number(r.amount_atomic || 0) / 1_000_000).toFixed(4);
      return `<tr>
        <td><code class="code-pill">${escapeHtml(r.payer.slice(0, 18))}</code></td>
        <td class="tabular"><strong>\$${usdc} USDC</strong></td>
        <td>${badge("info", r.network)}</td>
        <td><code class="code-pill">${escapeHtml(r.tx_hash ? r.tx_hash.slice(0, 16) + "…" : "-")}</code></td>
        <td class="tabular nowrap">${formatJst(r.created_at)}</td>
      </tr>`;
    })
    .join("");

  const queueHtml = (queueRows.results || [])
    .map((q) => {
      const stTone = q.status === "resolved" ? "ok" : q.status === "ignored" ? "neutral" : "warn";
      const stLabel = q.status === "resolved" ? "解決済み" : q.status === "ignored" ? "保留停止" : "生成待ち";
      return `<tr class="queue-row" data-search="${escapeHtml(`${q.ecosystem} ${q.package_name} ${q.normalized_error} ${q.status}`.toLowerCase())}">
        <td class="tabular"><strong>${q.demand_count}</strong>回 <span class="sub-text">(${q.unique_callers || 1}名)</span></td>
        <td>${badge(stTone, stLabel)} <span class="sub-text tabular">試行${q.attempt_count || 0}</span></td>
        <td>${badge("neutral", q.ecosystem)} <strong>${escapeHtml(q.package_name)}</strong></td>
        <td class="mono sub-text">${escapeHtml(q.normalized_error.slice(0, 100))}</td>
        <td class="tabular nowrap">${formatJst(q.last_seen_at)}</td>
      </tr>`;
    })
    .join("");

  const logHtml = (logRows.results || [])
    .map(
      (l) => `<tr>
        <td class="tabular nowrap">${formatJst(l.created_at)}</td>
        <td>${badge("neutral", l.source)}</td>
        <td class="tabular">追加 <strong>+${l.inserted_count}</strong> / キュー解決 <strong>${l.resolved_queue_count}</strong></td>
        <td class="sub-text">${escapeHtml(l.note)}</td>
      </tr>`
    )
    .join("");

  const noticeTextMap: Record<string, string> = {
    config_saved: "設定（日次無料枠・CTAバリアント）を保存しました。",
    harvest_ok: `無人採取＆進化淘汰を実行しました${detail ? `（${detail}）` : ""}。`,
    key_toggled: "APIキーのステータスを更新しました。",
  };
  const noticeMsg = notice && noticeTextMap[notice] ? noticeTextMap[notice] : "";

  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(env.ORACLE_NAME || "ErrorTax Oracle")} 管理コンソール</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&family=Noto+Sans+JP:wght@400;500;700;800&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #f4f6f8;
    --surface: #ffffff;
    --surface-sub: #f8fafc;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --text: #0f172a;
    --text-sub: #475569;
    --text-muted: #64748b;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --ok-bg: #ecfdf5;
    --ok-fg: #065f46;
    --ok-bd: #a7f3d0;
    --warn-bg: #fffbeb;
    --warn-fg: #92400e;
    --warn-bd: #fde68a;
    --danger-bg: #fef2f2;
    --danger-fg: #991b1b;
    --danger-bd: #fecaca;
    --info-bg: #eff6ff;
    --info-fg: #1e40af;
    --info-bd: #bfdbfe;
    --neutral-bg: #f1f5f9;
    --neutral-fg: #475569;
    --neutral-bd: #e2e8f0;
  }
  * { box-sizing: border-box; }
  body {
    font-family: "Inter", "Noto Sans JP", system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--text);
    margin: 0;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 30;
    background: rgba(255, 255, 255, 0.94);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
  }
  .topbar-inner {
    max-width: 1200px;
    margin: 0 auto;
    padding: 12px 20px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .brand-title { font-size: 17px; font-weight: 800; letter-spacing: -0.02em; margin: 0; }
  .brand-sub { font-size: 12px; color: var(--text-muted); }
  .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .nav-tabs {
    max-width: 1200px;
    margin: 0 auto;
    padding: 0 20px;
    display: flex;
    gap: 6px;
    overflow-x: auto;
    border-top: 1px solid #f1f5f9;
  }
  .tab-btn {
    background: transparent;
    color: var(--text-sub);
    border: 0;
    border-bottom: 2px solid transparent;
    padding: 10px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    border-radius: 0;
    transition: color 0.15s, border-color 0.15s;
  }
  .tab-btn:hover { color: var(--text); background: transparent; }
  .tab-btn.active { color: var(--accent); border-bottom-color: var(--accent); }
  .wrap { max-width: 1200px; margin: 0 auto; padding: 20px 20px 60px; }
  .alert {
    padding: 12px 16px;
    border-radius: 10px;
    margin-bottom: 16px;
    font-size: 13.5px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .alert-ok { background: var(--ok-bg); border: 1px solid var(--ok-bd); color: var(--ok-fg); }
  .alert-info { background: var(--info-bg); border: 1px solid var(--info-bd); color: var(--info-fg); }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    gap: 14px;
    margin-bottom: 18px;
  }
  .kpi-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px 18px;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
  }
  .kpi-label { font-size: 12px; font-weight: 600; color: var(--text-muted); margin-bottom: 6px; }
  .kpi-val { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; color: var(--text); font-variant-numeric: tabular-nums; }
  .kpi-val.accent { color: var(--accent); }
  .kpi-foot { font-size: 12px; color: var(--text-sub); margin-top: 6px; }
  .two-col { display: grid; grid-template-columns: 1.25fr 1fr; gap: 16px; margin-bottom: 16px; }
  @media (max-width: 900px) { .two-col { grid-template-columns: 1fr; } }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
    margin-bottom: 16px;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
    overflow-x: auto;
  }
  .card-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 12px;
  }
  .card-title { font-size: 15.5px; font-weight: 700; margin: 0; color: var(--text); }
  .card-desc { font-size: 12.5px; color: var(--text-muted); margin: 2px 0 0; }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
  .pill-btn {
    background: var(--neutral-bg);
    color: var(--text-sub);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .pill-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  .search-input {
    padding: 6px 11px;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    font-size: 12.5px;
    min-width: 190px;
    background: var(--surface);
    color: var(--text);
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th {
    text-align: left;
    padding: 8px 10px;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--text-muted);
    background: var(--surface-sub);
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  td { padding: 10px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  tbody tr:hover { background: #f8fafc; }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 700;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .badge-ok { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-bd); }
  .badge-warn { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-bd); }
  .badge-danger { background: var(--danger-bg); color: var(--danger-fg); border-color: var(--danger-bd); }
  .badge-info { background: var(--info-bg); color: var(--info-fg); border-color: var(--info-bd); }
  .badge-neutral { background: var(--neutral-bg); color: var(--neutral-fg); border-color: var(--neutral-bd); }
  .sub-text { font-size: 11.5px; color: var(--text-muted); margin-top: 2px; }
  .mono { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace; }
  .code-pill {
    font-family: "JetBrains Mono", ui-monospace, monospace;
    background: #f1f5f9;
    padding: 2px 6px;
    border-radius: 5px;
    font-size: 11.5px;
    color: #0f172a;
  }
  .tabular { font-variant-numeric: tabular-nums; }
  .nowrap { white-space: nowrap; }
  .mono-link, .link-btn { color: var(--accent); text-decoration: none; font-weight: 600; font-size: 12.5px; }
  .mono-link:hover, .link-btn:hover { text-decoration: underline; }
  .btn, button.btn-primary {
    background: var(--accent);
    color: #fff;
    border: 0;
    border-radius: 8px;
    padding: 8px 14px;
    font-size: 12.5px;
    font-weight: 700;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .btn:hover, button.btn-primary:hover { background: var(--accent-hover); }
  .btn-ghost {
    background: var(--surface);
    color: var(--text-sub);
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    padding: 7px 12px;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
  }
  .btn-ghost:hover { background: var(--surface-sub); color: var(--text); }
  .btn-sm { padding: 4px 10px; font-size: 11.5px; border-radius: 6px; border: 0; color: #fff; font-weight: 700; cursor: pointer; }
  .btn-danger { background: #dc2626; }
  .btn-ok { background: #059669; }
  .inline-form { margin: 0; display: inline; }
  .form-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: flex-end; margin-bottom: 14px; }
  .field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: 600; color: var(--text-sub); }
  .field input, .field select {
    padding: 7px 10px;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    font-size: 13px;
    background: var(--surface);
    color: var(--text);
  }
  .bar-track { width: 100%; max-width: 150px; height: 6px; background: #e2e8f0; border-radius: 999px; margin-top: 4px; overflow: hidden; }
  .bar-fill { height: 100%; background: var(--accent); border-radius: 999px; }
  .trend-bars { display: flex; align-items: flex-end; gap: 10px; height: 155px; padding: 10px 4px 4px; }
  .trend-col { flex: 1; display: flex; flex-direction: column; align-items: center; height: 100%; min-width: 34px; }
  .trend-num { font-size: 11px; font-weight: 700; color: var(--text-sub); margin-bottom: 4px; }
  .trend-track { flex: 1; width: 100%; max-width: 36px; background: #f1f5f9; border-radius: 6px; display: flex; align-items: flex-end; overflow: hidden; }
  .trend-fill { width: 100%; background: #93c5fd; border-radius: 6px 6px 0 0; display: flex; align-items: flex-end; transition: height 0.2s; }
  .trend-paid { width: 100%; background: #059669; }
  .trend-day { font-size: 11px; color: var(--text-muted); margin-top: 6px; }
  .legend { display: flex; gap: 14px; font-size: 11.5px; color: var(--text-sub); }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; }
  .empty-state { padding: 20px; text-align: center; color: var(--text-muted); font-size: 13px; background: var(--surface-sub); border-radius: 8px; }
  .panel.hidden { display: none; }
</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div>
          <h1 class="brand-title">ErrorTax Oracle 管理コンソール</h1>
          <div class="brand-sub">登録パッチ総数 ${patchCnt?.cnt || 0} 件（検証済み ${verifiedPatchesCount} / 昇格 ${promotedPatchesCount}） · 日次無料枠 ${runtimeCfg.freeDailyQuota}回</div>
        </div>
      </div>
      <div class="actions">
        <a href="/" class="btn-ghost" target="_blank">公開サイト ↗</a>
        <a href="/api/v1/catalog" class="btn-ghost" target="_blank">Catalog JSON</a>
        <form method="POST" action="/admin/harvest" class="inline-form" onsubmit="var b=this.querySelector('button');b.disabled=true;b.textContent='実行中…';">
          <button type="submit" class="btn-primary">今すぐ無人採取＆淘汰を実行</button>
        </form>
        <form method="POST" action="/admin/logout" class="inline-form">
          <button type="submit" class="btn-ghost">ログアウト</button>
        </form>
      </div>
    </div>
    <nav class="nav-tabs" aria-label="管理画面セクション">
      <button type="button" class="tab-btn active" data-tab="overview">📊 利用状況・収益</button>
      <button type="button" class="tab-btn" data-tab="rails">💳 課金レール・APIキー</button>
      <button type="button" class="tab-btn" data-tab="evolution">🤖 自律採取・AI戦略</button>
      <button type="button" class="tab-btn" data-tab="all">📋 すべて表示</button>
    </nav>
  </header>

  <main class="wrap">
    ${
      noticeMsg
        ? `<div class="alert alert-ok"><span>✅ ${escapeHtml(noticeMsg)}</span></div>`
        : ""
    }
    ${
      issuedKey
        ? `<div class="alert alert-ok">
             <div>
               <strong>新しいAPIキーを発行しました（今すぐ安全な場所に保存してください）</strong><br>
               <code id="issued-key-val" class="code-pill" style="font-size:14px;background:#fff;">${escapeHtml(issuedKey)}</code>
             </div>
             <button type="button" id="copy-issued-btn" class="btn-primary">キーをコピー</button>
           </div>`
        : ""
    }

    <!-- KPI サマリー -->
    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">有料解決コール（累計 / 直近24h）</div>
        <div class="kpi-val accent">${paidHits.toLocaleString()} 回</div>
        <div class="kpi-foot">従量換算約 \$${(paidHits * pricePerCall).toFixed(2)} · 24h増分 +${stats24h?.paid_hits_24h || 0}回</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">他AIの実利用（直近24時間）</div>
        <div class="kpi-val">${(stats24h?.calls_24h || 0).toLocaleString()} 回</div>
        <div class="kpi-foot">解決成功 ${stats24h?.hits_24h || 0}回 · 利用者数 ${stats24h?.callers_24h || 0}件 · x402 \$${x402TotalUsdc.toFixed(2)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">402案内 → 購入転換</div>
        <div class="kpi-val">${blocked402Calls} → ${checkoutStartCalls}</div>
        <div class="kpi-foot">遷移率 ${checkoutCvr} · Stripe成約 ${stripePaidCalls}件（有効キー Pro ${activeProKeys} / Pack ${activeCreditKeys}）</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">節約LLMトークン総数 &amp; 資産</div>
        <div class="kpi-val">${totalSavedTokens.toLocaleString()}</div>
        <div class="kpi-foot">検証パッチ ${verifiedPatchesCount}件 · 未解決キュー待ち ${pendingQueueCount}件</div>
      </div>
    </section>

    <!-- TAB 1: 利用状況・収益 -->
    <section class="panel" data-panel="overview">
      <div class="two-col">
        <div class="card" style="margin-bottom:0;">
          <div class="card-head">
            <div>
              <h2 class="card-title">過去7日間のアクセス推移</h2>
              <p class="card-desc">API実行数の日別推移（濃い緑＝有料解決 / 水色＝無料枠・案内）</p>
            </div>
            <div class="legend">
              <span><i class="dot" style="background:#059669;"></i>有料解決</span>
              <span><i class="dot" style="background:#93c5fd;"></i>無料枠・その他</span>
            </div>
          </div>
          ${trendHtml}
        </div>

        <div class="card" style="margin-bottom:0;">
          <div class="card-head">
            <div>
              <h2 class="card-title">課金レール別テレメトリ</h2>
              <p class="card-desc">外部AIがどの経由（無料/有料/決済）で呼び出しているかの集計</p>
            </div>
          </div>
          <table>
            <thead><tr><th>利用区分</th><th>呼出数</th><th>解決ヒット</th><th>節約トークン</th></tr></thead>
            <tbody>${railHtml || "<tr><td colspan='4' class='sub-text'>まだアクセス記録はありません。</td></tr>"}</tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">直近のAI利用アクティビティ（最新25件）</h2>
            <p class="card-desc">いつ・どの経路（Apify/RapidAPI/Stripe/無料枠）からどの機能やパッチが使われたかをリアルタイムに確認できます</p>
          </div>
          <input id="activity-search" class="search-input" type="search" placeholder="パッケージ・経路・機能で検索…">
        </div>
        <div class="toolbar">
          <button type="button" class="pill-btn active" data-filter="all">すべて</button>
          <button type="button" class="pill-btn" data-filter="paid">有料レールのみ</button>
          <button type="button" class="pill-btn" data-filter="free">無料枠のみ</button>
          <button type="button" class="pill-btn" data-filter="hit">解決成功のみ</button>
          <button type="button" class="pill-btn" data-filter="funnel">402・決済関連</button>
        </div>
        <table>
          <thead><tr><th>日時(JST)</th><th>経由レール</th><th>使用機能</th><th>結果</th><th>対象パッチ / 詳細</th><th>応答速度</th><th>呼出元ID</th></tr></thead>
          <tbody id="activity-body">${activityHtml || "<tr><td colspan='7' class='sub-text'>まだ呼び出しログはありません。</td></tr>"}</tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">よく解決されている人気パッチ TOP 10</h2>
            <p class="card-desc">AIエージェントが実際につまずいて頻繁に引き当てているエラー回避パッチ</p>
          </div>
        </div>
        <table>
          <thead><tr><th>順位</th><th>対象エラー / パッケージ</th><th>進化段階</th><th>累計解決</th><th>評価</th><th>ページ</th></tr></thead>
          <tbody>${topPatchesHtml || "<tr><td colspan='6' class='sub-text'>まだデータがありません。</td></tr>"}</tbody>
        </table>
      </div>
    </section>

    <!-- TAB 2: 課金レール・APIキー -->
    <section class="panel hidden" data-panel="rails">
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">課金レール本番接続ステータス</h2>
            <p class="card-desc">Stripe・Apify・RapidAPI・x402 の接続状況（任意項目が未設定でも稼働中の他レールには影響しません）</p>
          </div>
        </div>
        <table>
          <thead><tr><th>レール名</th><th>役割・受取経路</th><th>現在の状態</th><th>補足</th></tr></thead>
          <tbody>
            <tr>
              <td><strong>Stripe Checkout（ゆうちょ直入金可）</strong></td>
              <td>Pro月額 / 買い切りクレジットパック直販</td>
              <td>${statusBadge(stripeCheckoutReady && stripeWebhookReady, "全自動稼働", stripeCheckoutReady ? "Webhookシークレット未設定" : "未設定")}</td>
              <td class="sub-text">${stripeCheckoutReady && stripeWebhookReady ? "決済完了時にAPIキーを自動発行します" : "STRIPE_WEBHOOK_SECRET を設定するとWebhook自動反映されます"}</td>
            </tr>
            <tr>
              <td><strong>Apify Store（Wise出金対応）</strong></td>
              <td>AI開発者マーケット集客 (Pay-Per-Event \$0.03)</td>
              <td>${statusBadge(apifyReady, "接続済み", env.APIFY_PROXY_SECRET ? "Actor URL未設定" : "現状維持（未連動/保護中）", true)}</td>
              <td class="sub-text">既存Actor側のシークレットを保護しつつ稼働中</td>
            </tr>
            <tr>
              <td><strong>RapidAPI Hub</strong></td>
              <td>REST APIマーケット窓口（PayPal経由）</td>
              <td>${statusBadge(rapidReady, "接続済み", "シークレット任意未設定", true)}</td>
              <td class="sub-text">RAPIDAPI_PROXY_SECRET を登録すると専用ヘッダを検証します</td>
            </tr>
            <tr>
              <td><strong>x402（Base USDC 直決済）</strong></td>
              <td>HTTP 402 自律決済プロトコル (v1 &amp; v2)</td>
              <td>${statusBadge(x402Ready, "稼働中", "任意（ウォレット未設定）", true)}</td>
              <td class="sub-text">${x402Ready ? "Base上のUSDC即時決済を受付中です" : "X402_PAY_TO_ADDRESS 設定時のみ有効化されます"}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">自律収益チューニング &amp; A/B実験状況</h2>
            <p class="card-desc">無料枠の上限と402ブロック時の案内文面（CTAバリアント）の転換率</p>
          </div>
        </div>
        <form method="POST" action="/admin/config" class="form-row">
          <label class="field">日次無料枠 (1〜20回)
            <input name="free_daily_quota" type="number" min="1" max="20" value="${runtimeCfg.freeDailyQuota}" style="width:100px;">
          </label>
          <label class="field">402画面 CTAバリアント
            <select name="cta_variant">
              <option value="auto" ${runtimeCfg.ctaVariantSetting === "auto" ? "selected" : ""}>auto (A/B自動最適化)</option>
              <option value="roi_first" ${runtimeCfg.ctaVariantSetting === "roi_first" ? "selected" : ""}>roi_first（コスト節約額を強調）</option>
              <option value="credits_first" ${runtimeCfg.ctaVariantSetting === "credits_first" ? "selected" : ""}>credits_first（\$9買い切りパックを強調）</option>
              <option value="pay_as_you_go" ${runtimeCfg.ctaVariantSetting === "pay_as_you_go" ? "selected" : ""}>pay_as_you_go（Apify/従量課金を強調）</option>
            </select>
          </label>
          <button type="submit" class="btn-primary">設定を保存</button>
        </form>
        <table>
          <thead><tr><th>CTAバリアント</th><th>402案内表示</th><th>Checkout遷移</th><th>決済完了</th><th>遷移率</th></tr></thead>
          <tbody>${abHtml}</tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">API キー管理（Stripe自動発行・手動発行）</h2>
            <p class="card-desc">発行済みキーの利用量確認・停止/再開・顧客向けキーの手動発行ができます</p>
          </div>
          <input id="key-search" class="search-input" type="search" placeholder="メール・プランで絞り込み…">
        </div>
        <form method="POST" action="/admin/keys/issue" class="form-row">
          <label class="field" style="flex:1;min-width:180px;">顧客メモ / メールアドレス (任意)
            <input name="owner_email" placeholder="example@company.jp">
          </label>
          <label class="field">プラン
            <select name="plan">
              <option value="pro">Pro (30日更新)</option>
              <option value="credits">Credits (買い切り)</option>
              <option value="enterprise">Enterprise</option>
            </select>
          </label>
          <label class="field">上限コール数
            <input name="limit" type="number" value="50000" style="width:120px;">
          </label>
          <button type="submit" class="btn-primary">キーを発行</button>
        </form>
        <table>
          <thead><tr><th>APIキー / 顧客</th><th>プラン</th><th>利用数 / 上限</th><th>状態</th><th>発行日時(JST)</th><th>操作</th></tr></thead>
          <tbody id="key-body">${keysHtml || "<tr><td colspan='6' class='sub-text'>発行済みキーはまだありません。</td></tr>"}</tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">x402 決済レシート（直近15件）</h2>
            <p class="card-desc">Base ネットワーク上で確定した USDC 直接決済の履歴</p>
          </div>
        </div>
        <table>
          <thead><tr><th>支払元ウォレット</th><th>金額</th><th>ネットワーク</th><th>Tx Hash</th><th>日時(JST)</th></tr></thead>
          <tbody>${x402Html || "<tr><td colspan='5' class='sub-text'>x402 決済履歴はまだありません。</td></tr>"}</tbody>
        </table>
      </div>
    </section>

    <!-- TAB 3: 自律採取・AI戦略 -->
    <section class="panel hidden" data-panel="evolution">
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">進化ライフサイクル（量産・自動昇格・淘汰状況）</h2>
            <p class="card-desc">初期シード → ヒット蓄積で「昇格候補」→ 高評価維持で「エース昇格」→ 不評が多いものは自動で配信停止</p>
          </div>
        </div>
        <table>
          <thead><tr><th>状態</th><th>パッチ数</th><th>累計ヒット</th></tr></thead>
          <tbody>${lifecycleHtml || "<tr><td colspan='3' class='sub-text'>データなし</td></tr>"}</tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">自己増殖キュー（未解決エラー需要ランキング）</h2>
            <p class="card-desc">解決できなかった未知エラーを無償記録し、需要が高い順に自動生成（Gemini）へ回します</p>
          </div>
          <input id="queue-search" class="search-input" type="search" placeholder="パッケージ・エラー文で検索…">
        </div>
        <table>
          <thead><tr><th>需要</th><th>状態 / 試行</th><th>対象</th><th>正規化エラー</th><th>最終検知(JST)</th></tr></thead>
          <tbody id="queue-body">${queueHtml || "<tr><td colspan='5' class='sub-text'>キューは空です。</td></tr>"}</tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">動的ターゲットOSS監視リスト</h2>
            <p class="card-desc">ヒットを生まない監視対象は自動淘汰され、需要キューから新パッケージが自動追加されます</p>
          </div>
        </div>
        <table>
          <thead><tr><th>リポジトリ</th><th>エコシステム / パッケージ</th><th>追加経路</th><th>歩留まり (追加 / Hit / 失敗)</th><th>状態</th></tr></thead>
          <tbody>${watchHtml || "<tr><td colspan='5' class='sub-text'>初回Harvester実行時に自動初期化されます。</td></tr>"}</tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">AI Profit Strategist 自律改善ログ</h2>
            <p class="card-desc">日次で収益ファネルを分析して設定調整やPR改善案を提案・記録した履歴</p>
          </div>
        </div>
        <table>
          <thead><tr><th>日時(JST)</th><th>アクション</th><th>仮説・根拠</th><th>状態</th></tr></thead>
          <tbody>${strategyHtml || "<tr><td colspan='4' class='sub-text'>まだAI改善ログはありません。</td></tr>"}</tbody>
        </table>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">自動採取・淘汰（Cron / Actions / 手動）ログ</h2>
            <p class="card-desc">6時間ごとのWorker定期実行やGitHub Actionsからのパッチ投入結果</p>
          </div>
        </div>
        <table>
          <thead><tr><th>日時(JST)</th><th>実行元</th><th>追加 / キュー解決</th><th>詳細</th></tr></thead>
          <tbody>${logHtml || "<tr><td colspan='4' class='sub-text'>ログなし</td></tr>"}</tbody>
        </table>
      </div>
    </section>
  </main>

  <script>
  (function () {
    var tabButtons = document.querySelectorAll('.tab-btn');
    var panels = document.querySelectorAll('.panel');

    function setTab(name) {
      for (var i = 0; i < tabButtons.length; i++) {
        var btn = tabButtons[i];
        btn.classList.toggle('active', btn.getAttribute('data-tab') === name);
      }
      for (var j = 0; j < panels.length; j++) {
        var p = panels[j];
        var show = name === 'all' || p.getAttribute('data-panel') === name;
        p.classList.toggle('hidden', !show);
      }
      try { sessionStorage.setItem('eto_admin_tab', name); } catch (e) {}
      if (window.history && window.history.replaceState) {
        window.history.replaceState(null, '', '#' + name);
      }
    }

    for (var i = 0; i < tabButtons.length; i++) {
      tabButtons[i].addEventListener('click', function () {
        setTab(this.getAttribute('data-tab') || 'overview');
      });
    }

    var initialTab = (window.location.hash || '').replace('#', '');
    if (!initialTab) {
      try { initialTab = sessionStorage.getItem('eto_admin_tab') || ''; } catch (e) {}
    }
    if (['overview', 'rails', 'evolution', 'all'].indexOf(initialTab) >= 0) {
      setTab(initialTab);
    }

    var copyBtn = document.getElementById('copy-issued-btn');
    var keyEl = document.getElementById('issued-key-val');
    if (copyBtn && keyEl && navigator.clipboard) {
      copyBtn.addEventListener('click', function () {
        navigator.clipboard.writeText(keyEl.textContent || '').then(function () {
          copyBtn.textContent = 'コピーしました ✓';
        });
      });
    }

    var currentFilter = 'all';
    var actSearch = document.getElementById('activity-search');
    var actPills = document.querySelectorAll('.pill-btn[data-filter]');
    var actRows = document.querySelectorAll('#activity-body .activity-row');

    function filterActivity() {
      var q = actSearch ? actSearch.value.trim().toLowerCase() : '';
      for (var k = 0; k < actRows.length; k++) {
        var row = actRows[k];
        var cat = row.getAttribute('data-cat');
        var hit = row.getAttribute('data-hit');
        var text = row.getAttribute('data-search') || '';
        var passCat =
          currentFilter === 'all' ||
          (currentFilter === 'hit' ? hit === '1' : cat === currentFilter);
        var passText = !q || text.indexOf(q) >= 0;
        row.style.display = passCat && passText ? '' : 'none';
      }
    }

    for (var pIdx = 0; pIdx < actPills.length; pIdx++) {
      actPills[pIdx].addEventListener('click', function () {
        currentFilter = this.getAttribute('data-filter') || 'all';
        for (var m = 0; m < actPills.length; m++) {
          actPills[m].classList.toggle('active', actPills[m] === this);
        }
        filterActivity();
      });
    }
    if (actSearch) actSearch.addEventListener('input', filterActivity);

    function bindSimpleSearch(inputId, rowSelector) {
      var el = document.getElementById(inputId);
      if (!el) return;
      var rows = document.querySelectorAll(rowSelector);
      el.addEventListener('input', function () {
        var q = el.value.trim().toLowerCase();
        for (var r = 0; r < rows.length; r++) {
          var t = rows[r].getAttribute('data-search') || '';
          rows[r].style.display = !q || t.indexOf(q) >= 0 ? '' : 'none';
        }
      });
    }
    bindSimpleSearch('key-search', '#key-body .key-row');
    bindSimpleSearch('queue-search', '#queue-body .queue-row');
  })();
  </script>
</body>
</html>`;

  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}


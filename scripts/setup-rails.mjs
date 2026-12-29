#!/usr/bin/env node
/**
 * 全課金・集客レール（Stripe / Apify Store / x402 / 特商法設定）統合自動セットアップ
 *
 * 使い方 (CI/非対話モード):
 *   CLOUDFLARE_API_TOKEN=... STRIPE_SECRET_KEY=sk_live_... APIFY_TOKEN=apify_api_... X402_PAY_TO_ADDRESS=0x... node scripts/setup-rails.mjs --auto --no-write-toml
 *
 * 使い方 (対話モード):
 *   npm run setup:rails
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const auto = process.argv.includes("--auto") || process.argv.includes("--yes") || Boolean(process.env.CI);
const noWriteToml = process.argv.includes("--no-write-toml");
const rl = auto ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q, def = "") =>
  auto || !rl ? Promise.resolve(def) : new Promise((r) => rl.question(q, (ans) => r(ans.trim() || def)));

function readWranglerVar(toml, key) {
  const m = toml.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m"));
  return m ? m[1] : "";
}

function setWranglerVar(toml, key, val) {
  const safeVal = String(val).replace(/"/g, '\\"');
  const re = new RegExp(`^(${key}\\s*=\\s*)"[^"]*"`, "m");
  if (re.test(toml)) {
    return toml.replace(re, `$1"${safeVal}"`);
  }
  const idx = toml.indexOf("[vars]");
  if (idx !== -1) {
    return `${toml.trimEnd()}\n${key} = "${safeVal}"\n`;
  }
  return `${toml.trimEnd()}\n[vars]\n${key} = "${safeVal}"\n`;
}

function readSavedCredentials() {
  if (!fs.existsSync(".oracle-credentials.txt")) return {};
  const out = {};
  for (const line of fs.readFileSync(".oracle-credentials.txt", "utf-8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)\s*:\s*(.+)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

async function ensureCloudflareAuth() {
  const token = (process.env.CLOUDFLARE_API_TOKEN || "").replace(/\s+/g, "");
  if (token) process.env.CLOUDFLARE_API_TOKEN = token;
  const acct = (process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "").trim();
  if (acct) {
    process.env.CLOUDFLARE_ACCOUNT_ID = acct;
    return true;
  }
  if (!token) return !auto;

  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/accounts?per_page=5", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const j = await res.json();
    const id = j?.result?.[0]?.id ? String(j.result[0].id).trim() : "";
    if (res.ok && id) {
      process.env.CLOUDFLARE_ACCOUNT_ID = id;
      console.log(`[cloudflare] Detected Account ID (${id.slice(0, 6)}...)`);
      return true;
    }
    console.warn(`[cloudflare] Unable to resolve Account ID (HTTP ${res.status})`);
  } catch (err) {
    console.warn(`[cloudflare] Account lookup error: ${err.message}`);
  }
  return false;
}

function putSecret(name, value, canSyncCloudflare) {
  const clean = String(value || "").trim();
  if (!clean || !canSyncCloudflare) return false;
  const res = spawnSync("npx", ["wrangler", "secret", "put", name], {
    input: `${clean}\n`,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
    shell: process.platform === "win32",
  });
  if (res.status === 0) {
    console.log(`[cloudflare] Synced secret: ${name}`);
    return true;
  }
  console.warn(`[cloudflare] Failed to sync ${name} (exit ${res.status})`);
  return false;
}

async function stripeRequest(secretKey, method, apiPath, params = null) {
  const headers = { Authorization: `Bearer ${secretKey}` };
  let body;
  if (params) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(params).toString();
  }
  const res = await fetch(`https://api.stripe.com${apiPath}`, { method, headers, body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Stripe ${method} ${apiPath} HTTP ${res.status}: ${json?.error?.message || "request failed"}`);
  }
  return json;
}

async function probeWorkerStripeWebhook(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/webhook/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    // 400 Invalid signature => STRIPE_WEBHOOK_SECRET already set on Worker; 503 => not set yet
    return res.status;
  } catch {
    return 0;
  }
}

async function setupStripe(stripeKey, baseUrl, currency, canSyncCloudflare) {
  console.log("\n[1/4] Stripe レール設定＆ステータス確認中...");
  try {
    const acct = await stripeRequest(stripeKey, "GET", "/v1/account");
    const dueCount = Array.isArray(acct?.requirements?.currently_due) ? acct.requirements.currently_due.length : 0;
    console.log(
      `[Stripe] Account status: charges_enabled=${Boolean(acct.charges_enabled)}, payouts_enabled=${Boolean(acct.payouts_enabled)}, pending_requirements=${dueCount}`
    );
  } catch (err) {
    console.warn(`[Stripe] Account check skipped (${err.message})`);
  }

  let webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
  const webhookUrl = `${baseUrl}/webhook/stripe`;
  const workerWebhookStatus = await probeWorkerStripeWebhook(baseUrl);

  if (webhookSecret) {
    console.log("[Stripe] Using supplied STRIPE_WEBHOOK_SECRET.");
  } else if (workerWebhookStatus === 400) {
    console.log("[Stripe] Worker /webhook/stripe already configured (HTTP 400 unsigned probe). Reusing existing webhook.");
  } else {
    const existingHooks = await stripeRequest(stripeKey, "GET", "/v1/webhook_endpoints?limit=50");
    const matching = (existingHooks.data || []).filter((h) => h.url === webhookUrl);
    for (const stale of matching) {
      await stripeRequest(stripeKey, "DELETE", `/v1/webhook_endpoints/${encodeURIComponent(stale.id)}`);
      console.log(`[Stripe] Replaced stale webhook without stored secret: ${stale.id}`);
    }
    const createdHook = await stripeRequest(stripeKey, "POST", "/v1/webhook_endpoints", {
      url: webhookUrl,
      "enabled_events[0]": "checkout.session.completed",
      "enabled_events[1]": "invoice.payment_succeeded",
      "enabled_events[2]": "customer.subscription.deleted",
    });
    webhookSecret = createdHook.secret || "";
    console.log(`[Stripe] Registered webhook: ${createdHook.id} -> ${webhookUrl}`);
  }

  putSecret("STRIPE_SECRET_KEY", stripeKey, canSyncCloudflare);
  if (webhookSecret) {
    putSecret("STRIPE_WEBHOOK_SECRET", webhookSecret, canSyncCloudflare);
  }

  // Dynamic Checkout (/v1/checkout/start?plan=pro|credits) works immediately via STRIPE_SECRET_KEY.
  // Payment Links are only created when explicitly requested to avoid duplicating Stripe catalog items.
  let proLinkUrl = "";
  let creditsLinkUrl = "";
  if (process.env.STRIPE_CREATE_LINKS === "1") {
    const successUrl = `${baseUrl}/v1/checkout/success?session_id={CHECKOUT_SESSION_ID}`;
    const existingLinks = await stripeRequest(stripeKey, "GET", "/v1/payment_links?active=true&limit=30");
    const foundPro = (existingLinks.data || []).find((l) => l?.metadata?.plan === "pro");
    const foundCred = (existingLinks.data || []).find((l) => l?.metadata?.plan === "credits");

    if (foundPro?.url) {
      proLinkUrl = foundPro.url;
    } else {
      const proProduct = await stripeRequest(stripeKey, "POST", "/v1/products", {
        name: "ErrorTax Oracle Pro API Key (50,000 calls/month)",
        description: "Deterministic code patches & JP M2M tools via REST & MCP (No-Cure-No-Pay).",
      });
      const proPrice = await stripeRequest(stripeKey, "POST", "/v1/prices", {
        product: proProduct.id,
        currency,
        unit_amount: currency === "jpy" ? "2980" : "1900",
        "recurring[interval]": "month",
      });
      const proLink = await stripeRequest(stripeKey, "POST", "/v1/payment_links", {
        "line_items[0][price]": proPrice.id,
        "line_items[0][quantity]": "1",
        "after_completion[type]": "redirect",
        "after_completion[redirect][url]": successUrl,
        "metadata[plan]": "pro",
        "metadata[calls]": "50000",
      });
      proLinkUrl = proLink.url || "";
    }

    if (foundCred?.url) {
      creditsLinkUrl = foundCred.url;
    } else {
      const credProduct = await stripeRequest(stripeKey, "POST", "/v1/products", {
        name: "ErrorTax Oracle 500-Call Credit Pack",
        description: "One-time prepaid API key pack (No-Cure-No-Pay, no monthly lock-in).",
      });
      const credPrice = await stripeRequest(stripeKey, "POST", "/v1/prices", {
        product: credProduct.id,
        currency,
        unit_amount: currency === "jpy" ? "1500" : "900",
      });
      const credLink = await stripeRequest(stripeKey, "POST", "/v1/payment_links", {
        "line_items[0][price]": credPrice.id,
        "line_items[0][quantity]": "1",
        "after_completion[type]": "redirect",
        "after_completion[redirect][url]": successUrl,
        "metadata[plan]": "credits",
        "metadata[calls]": "500",
      });
      creditsLinkUrl = credLink.url || "";
    }
  }

  return { proLinkUrl, creditsLinkUrl };
}

async function apifyRequest(token, method, apiPath, bodyObj = null) {
  const headers = { Authorization: `Bearer ${token}` };
  let body;
  if (bodyObj !== null) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(bodyObj);
  }
  const res = await fetch(`https://api.apify.com/v2${apiPath}`, { method, headers, body });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, status: res.status, json };
}

function collectApifySourceFiles(actorDir) {
  const files = [
    "package.json",
    "Dockerfile",
    "main.js",
    "README.md",
    ".actor/actor.json",
    ".actor/input_schema.json",
    ".actor/output_schema.json",
    ".actor/dataset_schema.json",
    ".actor/pay_per_event.json",
  ];
  return files.map((rel) => ({
    name: rel,
    format: "TEXT",
    content: fs.readFileSync(path.join(actorDir, rel), "utf-8"),
  }));
}

async function setupApify(apifyToken, baseUrl, canSyncCloudflare) {
  console.log("\n[2/4] Apify Store Actor 自動デプロイ＆ビルド中...");
  const me = await apifyRequest(apifyToken, "GET", "/users/me");
  if (!me.ok || !me.json?.data?.username) {
    throw new Error(`Apify auth failed (HTTP ${me.status}): ${me.json?.error?.message || "invalid APIFY_TOKEN"}`);
  }
  const username = String(me.json.data.username).trim();
  const actorName = "agentic-error-tax-oracle";
  const actorSlug = `${username}~${actorName}`;
  const actorDir = path.resolve(process.cwd(), "apify-actor");
  const sourceFiles = collectApifySourceFiles(actorDir);

  const saved = readSavedCredentials();
  const explicitApifySecret = (process.env.APIFY_PROXY_SECRET || "").trim() || saved.APIFY_PROXY_SECRET;
  const existing = await apifyRequest(apifyToken, "GET", `/actors/${encodeURIComponent(actorSlug)}`);

  if (!explicitApifySecret && existing.ok && process.argv.includes("--apify-only")) {
    console.log(
      "[Apify] Existing Actor found without APIFY_PROXY_SECRET in env/CI; skipping secret-rotating overwrite (set APIFY_PROXY_SECRET in GitHub Secrets for auto CI sync)."
    );
    return `https://apify.com/${username}/${actorName}`;
  }

  const apifySecret = explicitApifySecret || `apify_${crypto.randomBytes(20).toString("hex")}`;

  putSecret("APIFY_PROXY_SECRET", apifySecret, canSyncCloudflare);

  const envVars = [
    { name: "ORACLE_URL", value: baseUrl, isSecret: false },
    { name: "APIFY_PROXY_SECRET", value: apifySecret, isSecret: true },
  ];

  let actorId = "";
  if (existing.status === 404) {
    const created = await apifyRequest(apifyToken, "POST", "/actors", {
      name: actorName,
      title: "AI Coding Error Patch Oracle (Breaking Changes & JP API Fixes)",
      description:
        "Deterministic verified code fixes for Next.js, React 19, Cloudflare Workers, Stripe, Pydantic v2, FastAPI, LINE, Rakuten, PayPay, NTA Invoice, and jGrants errors. Built for AI agents with No-Cure-No-Pay billing.",
      isPublic: false,
      categories: ["DEVELOPER_TOOLS"],
      versions: [
        {
          versionNumber: "1.1",
          sourceType: "SOURCE_FILES",
          buildTag: "latest",
          envVars,
          sourceFiles,
        },
      ],
    });
    if (!created.ok) {
      throw new Error(`Apify Actor create failed (HTTP ${created.status}): ${created.json?.error?.message || "error"}`);
    }
    actorId = created.json.data.id;
    console.log(`[Apify] Created Actor: https://apify.com/${username}/${actorName} (${actorId})`);
  } else if (existing.ok && existing.json?.data?.id) {
    actorId = existing.json.data.id;
    const verCheck = await apifyRequest(apifyToken, "GET", `/actors/${actorId}/versions/1.1`);
    const verPayload = {
      versionNumber: "1.1",
      sourceType: "SOURCE_FILES",
      buildTag: "latest",
      envVars,
      sourceFiles,
    };
    const verRes =
      verCheck.status === 404
        ? await apifyRequest(apifyToken, "POST", `/actors/${actorId}/versions`, verPayload)
        : await apifyRequest(apifyToken, "PUT", `/actors/${actorId}/versions/1.1`, verPayload);
    if (!verRes.ok) {
      throw new Error(`Apify version sync failed (HTTP ${verRes.status}): ${verRes.json?.error?.message || "error"}`);
    }
    console.log(`[Apify] Updated Actor source & secret envVars: https://apify.com/${username}/${actorName}`);
  } else {
    throw new Error(`Apify Actor lookup failed (HTTP ${existing.status}): ${existing.json?.error?.message || "error"}`);
  }

  // Pre-configure Pay-Per-Event pricing if permitted by account state (non-fatal if Store payout profile pending)
  const ppeRes = await apifyRequest(apifyToken, "PUT", `/actors/${actorId}`, {
    pricingInfos: [
      {
        pricingModel: "PAY_PER_EVENT",
        pricingPerEvent: {
          actorChargeEvents: {
            "oracle-resolution": {
              eventTitle: "Verified Resolution or Deterministic Tool Execution",
              eventDescription:
                "Charged ONLY when a verified fix patch is returned or a Japanese M2M tool succeeds (No-Cure-No-Pay).",
              eventPriceUsd: 0.03,
              isPrimaryEvent: true,
            },
          },
        },
        isPPEPlatformUsagePaidByUser: false,
      },
    ],
  });
  if (ppeRes.ok) {
    console.log("[Apify] Pay-Per-Event ($0.03 / oracle-resolution) configured.");
  } else {
    console.log(
      `[Apify] Pay-Per-Event API skipped (HTTP ${ppeRes.status}: complete Payout/Wise + Store listing in Apify Console if prompted).`
    );
  }

  const build = await apifyRequest(
    apifyToken,
    "POST",
    `/actors/${actorId}/builds?version=1.1&tag=latest&waitForFinish=60`
  );
  if (!build.ok) {
    console.warn(`[Apify] Build trigger returned HTTP ${build.status}: ${build.json?.error?.message || ""}`);
  } else {
    console.log(`[Apify] Build ${build.json?.data?.id || ""} status: ${build.json?.data?.status || "STARTED"}`);
  }

  const actorUrl = `https://apify.com/${username}/${actorName}`;
  putSecret("APIFY_ACTOR_URL", actorUrl, canSyncCloudflare);
  return actorUrl;
}

async function main() {
  const autoOnlyApify = process.argv.includes("--apify-only");
  let toml = fs.readFileSync("wrangler.toml", "utf-8");
  const baseUrl = (process.env.ORACLE_URL || readWranglerVar(toml, "PUBLIC_BASE_URL")).replace(/\/$/, "");
  console.log("=== Agentic Error-Tax Oracle 3レール自動セットアップ ===");
  console.log(`Target Worker URL: ${baseUrl}`);

  const canSyncCloudflare = await ensureCloudflareAuth();
  if (!canSyncCloudflare) {
    console.warn("[WARN] Cloudflare認証が見つからないため、wrangler secret put はスキップされます。");
  }

  // 1. Stripe
  const stripeKey = autoOnlyApify
    ? ""
    : (process.env.STRIPE_SECRET_KEY || "").trim() ||
      (await ask("\n[1/4] Stripe Secret Key (sk_live_... / Enterでスキップ): "));
  if (stripeKey) {
    const currency = ((await ask("Stripe 通貨 [jpy / usd] (既定: jpy): ", "jpy")) || "jpy").toLowerCase();
    const res = await setupStripe(stripeKey, baseUrl, currency === "usd" ? "usd" : "jpy", canSyncCloudflare);
    if (!noWriteToml) {
      if (res.proLinkUrl) toml = setWranglerVar(toml, "STRIPE_PAYMENT_LINK", res.proLinkUrl);
      if (res.creditsLinkUrl) toml = setWranglerVar(toml, "STRIPE_CREDITS_PAYMENT_LINK", res.creditsLinkUrl);
    }
  } else {
    console.log("\n[1/4] Stripe セットアップをスキップしました。");
    if (!autoOnlyApify && process.env.STRIPE_WEBHOOK_SECRET) {
      putSecret("STRIPE_WEBHOOK_SECRET", process.env.STRIPE_WEBHOOK_SECRET, canSyncCloudflare);
    }
  }

  // 2. Apify Store
  const apifyToken =
    (process.env.APIFY_TOKEN || "").trim() ||
    (autoOnlyApify ? "" : await ask("\n[2/4] Apify Personal API Token (apify_api_... / Enterでスキップ): "));
  let detectedActorUrl = "";
  if (apifyToken) {
    detectedActorUrl = await setupApify(apifyToken, baseUrl, canSyncCloudflare);
  } else {
    console.log("\n[2/4] APIFY_TOKEN 未指定のため Apify Actor 自動作成・ビルドをスキップしました。");
    if (!autoOnlyApify && process.env.APIFY_PROXY_SECRET) {
      putSecret("APIFY_PROXY_SECRET", process.env.APIFY_PROXY_SECRET, canSyncCloudflare);
    }
  }

  if (autoOnlyApify) {
    if (rl) rl.close();
    return;
  }

  const manualApifyUrl =
    detectedActorUrl ||
    (process.env.APIFY_ACTOR_URL || "").trim() ||
    (await ask(`公開済み Apify Actor URL (現在: ${readWranglerVar(toml, "APIFY_ACTOR_URL") || "未設定"} / Enterでスキップ): `));
  if (manualApifyUrl) {
    if (!noWriteToml) toml = setWranglerVar(toml, "APIFY_ACTOR_URL", manualApifyUrl);
    if (!detectedActorUrl) putSecret("APIFY_ACTOR_URL", manualApifyUrl, canSyncCloudflare);
  }

  // 3. x402 Base USDC
  const curX402 = readWranglerVar(toml, "X402_PAY_TO_ADDRESS");
  const x402Addr =
    (process.env.X402_PAY_TO_ADDRESS || "").trim() ||
    (await ask(`\n[3/4] x402 Base 受取ウォレット 0x... (現在: ${curX402 || "未設定"} / Enterで維持): `, curX402));
  if (x402Addr) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(x402Addr)) {
      throw new Error(`Invalid EVM address for X402_PAY_TO_ADDRESS: ${x402Addr}`);
    }
    if (!noWriteToml) toml = setWranglerVar(toml, "X402_PAY_TO_ADDRESS", x402Addr);
    putSecret("X402_PAY_TO_ADDRESS", x402Addr, canSyncCloudflare);
    console.log(`[x402] Activated pay_to address: ${x402Addr}`);
  } else {
    console.log("\n[3/4] X402_PAY_TO_ADDRESS 未指定のため x402 セットアップをスキップしました。");
  }

  // 4. Optional Tokushoho, Resend & IndexNow Secrets
  for (const key of [
    "RESEND_API_KEY",
    "MAIL_FROM",
    "TOKUSHOHO_SELLER",
    "TOKUSHOHO_ADDRESS",
    "TOKUSHOHO_PHONE",
    "TOKUSHOHO_EMAIL",
    "INDEXNOW_KEY",
  ]) {
    if (process.env[key]) {
      putSecret(key, process.env[key], canSyncCloudflare);
    }
  }

  if (!noWriteToml) {
    fs.writeFileSync("wrangler.toml", toml, "utf-8");
  }

  console.log("\n[4/4] Discovery & Legal URLs:");
  console.log(`  Pricing Catalog : ${baseUrl}/api/v1/catalog`);
  console.log(`  Tokushoho (JP)  : ${baseUrl}/tokushoho`);
  console.log(`  Terms & Privacy : ${baseUrl}/terms`);
  console.log(`  MCP Endpoint    : ${baseUrl}/mcp`);
  console.log(`  x402 Manifest   : ${baseUrl}/.well-known/x402`);
  if (rl) rl.close();
}

main().catch((err) => {
  console.error(`[setup-rails] ERROR: ${err.message}`);
  if (rl) rl.close();
  process.exit(1);
});

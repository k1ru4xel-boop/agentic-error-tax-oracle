#!/usr/bin/env node
/**
 * 全課金・集客レール（Stripe / x402 / Apify / MCP Directories）統合セットアップウィザード
 *
 * 使い方:
 *   STRIPE_SECRET_KEY=sk_live_... X402_PAY_TO_ADDRESS=0x... node scripts/setup-rails.mjs
 *   または対話モード:
 *   npm run setup:rails
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const auto = process.argv.includes("--yes") || process.argv.includes("--auto");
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
  return `${toml.trimEnd()}\n${key} = "${safeVal}"\n`;
}

async function stripeRequest(secretKey, method, path, params = null) {
  const headers = { Authorization: `Bearer ${secretKey}` };
  let body;
  if (params) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(params).toString();
  }
  const res = await fetch(`https://api.stripe.com/v1${path}`, { method, headers, body });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`Stripe ${method} ${path} HTTP ${res.status}: ${json?.error?.message || JSON.stringify(json)}`);
  }
  return json;
}

function putSecret(name, value) {
  if (!value) return false;
  const res = spawnSync("npx", ["wrangler", "secret", "put", name], {
    input: `${value}\n`,
    encoding: "utf-8",
    stdio: ["pipe", "inherit", "inherit"],
    shell: process.platform === "win32",
  });
  return res.status === 0;
}

async function setupStripe(stripeKey, baseUrl, currency = "jpy") {
  console.log("\n[1/4] Stripe 商品・Payment Link・Webhook を自動構築中...");
  const successUrl = `${baseUrl}/v1/checkout/success?session_id={CHECKOUT_SESSION_ID}`;
  const webhookUrl = `${baseUrl}/webhook/stripe`;

  const proProduct = await stripeRequest(stripeKey, "POST", "/products", {
    name: "ErrorTax Oracle Pro API Key (50,000 calls/month)",
    description: "Deterministic code patches & JP M2M tools via REST & MCP (No-Cure-No-Pay).",
  });
  const proPrice = await stripeRequest(stripeKey, "POST", "/prices", {
    product: proProduct.id,
    currency,
    unit_amount: currency === "jpy" ? "2980" : "1900",
    "recurring[interval]": "month",
  });
  const proLink = await stripeRequest(stripeKey, "POST", "/payment_links", {
    "line_items[0][price]": proPrice.id,
    "line_items[0][quantity]": "1",
    "after_completion[type]": "redirect",
    "after_completion[redirect][url]": successUrl,
    "metadata[plan]": "pro",
    "metadata[calls]": "50000",
  });

  const credProduct = await stripeRequest(stripeKey, "POST", "/products", {
    name: "ErrorTax Oracle 500-Call Credit Pack",
    description: "One-time prepaid API key pack (No-Cure-No-Pay, no monthly lock-in).",
  });
  const credPrice = await stripeRequest(stripeKey, "POST", "/prices", {
    product: credProduct.id,
    currency,
    unit_amount: currency === "jpy" ? "1500" : "900",
  });
  const credLink = await stripeRequest(stripeKey, "POST", "/payment_links", {
    "line_items[0][price]": credPrice.id,
    "line_items[0][quantity]": "1",
    "after_completion[type]": "redirect",
    "after_completion[redirect][url]": successUrl,
    "metadata[plan]": "credits",
    "metadata[calls]": "500",
  });

  const existingHooks = await stripeRequest(stripeKey, "GET", "/webhook_endpoints?limit=20");
  let webhookSecret = "";
  const matched = (existingHooks.data || []).find((h) => h.url === webhookUrl && h.status === "enabled");
  if (matched) {
    console.log(`[Stripe] 既存 Webhook を再利用: ${matched.id} (${webhookUrl})`);
  } else {
    const createdHook = await stripeRequest(stripeKey, "POST", "/webhook_endpoints", {
      url: webhookUrl,
      "enabled_events[0]": "checkout.session.completed",
      "enabled_events[1]": "invoice.payment_succeeded",
      "enabled_events[2]": "customer.subscription.deleted",
    });
    webhookSecret = createdHook.secret || "";
    console.log(`[Stripe] 新規 Webhook を登録: ${createdHook.id}`);
  }

  return {
    proLinkUrl: proLink.url,
    creditsLinkUrl: credLink.url,
    webhookSecret,
  };
}

async function main() {
  let toml = fs.readFileSync("wrangler.toml", "utf-8");
  const baseUrl = (process.env.ORACLE_URL || readWranglerVar(toml, "PUBLIC_BASE_URL")).replace(/\/$/, "");
  console.log("=== Agentic Error-Tax Oracle 全課金・集客レール統合セットアップ ===");
  console.log(`Target Worker URL: ${baseUrl}\n`);

  // 1. Stripe
  const stripeKey =
    (process.env.STRIPE_SECRET_KEY || "").trim() ||
    (await ask("Stripe Secret Key (sk_live_... / sk_test_... / Enterでスキップ): "));
  if (stripeKey) {
    const currency = ((await ask("Stripe 通貨 [jpy / usd] (既定: jpy): ", "jpy")) || "jpy").toLowerCase();
    const res = await setupStripe(stripeKey, baseUrl, currency === "usd" ? "usd" : "jpy");
    toml = setWranglerVar(toml, "STRIPE_PAYMENT_LINK", res.proLinkUrl);
    toml = setWranglerVar(toml, "STRIPE_CREDITS_PAYMENT_LINK", res.creditsLinkUrl);
    console.log(`  Pro Link    : ${res.proLinkUrl}`);
    console.log(`  Credits Link: ${res.creditsLinkUrl}`);
    if (process.env.CLOUDFLARE_API_TOKEN || !auto) {
      putSecret("STRIPE_SECRET_KEY", stripeKey);
      if (res.webhookSecret) {
        putSecret("STRIPE_WEBHOOK_SECRET", res.webhookSecret);
      } else {
        console.log("[WARN] 既存 Webhook の Signing Secret (whsec_...) は Stripe 管理画面から必要に応じて wrangler secret put STRIPE_WEBHOOK_SECRET してください。");
      }
    }
  } else {
    console.log("[1/4] Stripe 自動構築をスキップしました。");
  }

  // 2. x402 Base USDC
  const curX402 = readWranglerVar(toml, "X402_PAY_TO_ADDRESS");
  const x402Addr =
    (process.env.X402_PAY_TO_ADDRESS || "").trim() ||
    (await ask(`\n[2/4] x402 Base USDC 受取ウォレットアドレス 0x... (現在: ${curX402 || "未設定"} / Enterで維持): `, curX402));
  if (x402Addr) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(x402Addr)) {
      throw new Error(`Invalid EVM address for X402_PAY_TO_ADDRESS: ${x402Addr}`);
    }
    toml = setWranglerVar(toml, "X402_PAY_TO_ADDRESS", x402Addr);
    console.log(`  x402 Pay-To Address 設定済み: ${x402Addr}`);
  }

  // 3. Apify Actor URL
  const curApify = readWranglerVar(toml, "APIFY_ACTOR_URL");
  const apifyUrl =
    (process.env.APIFY_ACTOR_URL || "").trim() ||
    (await ask(`\n[3/4] 公開済み Apify Actor URL (現在: ${curApify || "未設定"} / Enterで維持): `, curApify));
  if (apifyUrl) {
    toml = setWranglerVar(toml, "APIFY_ACTOR_URL", apifyUrl);
  }

  fs.writeFileSync("wrangler.toml", toml, "utf-8");

  // 4. Discovery & MCP Directory summary
  console.log("\n[4/4] MCPディレクトリ＆ディスカバリー確認用URL:");
  console.log(`  MCP Endpoint  : ${baseUrl}/mcp`);
  console.log(`  MCP Card      : ${baseUrl}/.well-known/mcp/server-card.json`);
  console.log(`  x402 Manifest : ${baseUrl}/.well-known/x402`);
  console.log(`  Pricing JSON  : ${baseUrl}/api/v1/catalog`);
  console.log(`  Glama Manifest: glama.json (GitHub直下に配置済み)`);
  console.log(`  MCP Registry  : server.json (npx/mcp-publisher validate && mcp-publisher publish)`);
  console.log(`  Apify Actor   : apify-actor/ (Wise出金対応・GitHub連携で即ビルド可)`);
  console.log("\n完了！ wrangler.toml の変更をコミット・プッシュすると本番 Workers へ反映されます。");

  if (rl) rl.close();
}

main().catch((err) => {
  console.error(`[setup-rails] ERROR: ${err.message}`);
  if (rl) rl.close();
  process.exit(1);
});

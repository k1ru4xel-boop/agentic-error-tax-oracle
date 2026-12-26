#!/usr/bin/env node
/**
 * AIトークン裁定型・エラー税オラクル 完全自動構築＆無停止アップグレードウィザード (v2.0)
 * 実行:
 *   npm run setup        # 対話モード
 *   npm run setup:auto   # 完全非対話モード (CLOUDFLARE_API_TOKEN 環境変数使用)
 */
import { execSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

const autoMode =
  process.argv.includes("--auto") ||
  process.argv.includes("--yes") ||
  Boolean(process.env.CLOUDFLARE_API_TOKEN && process.env.CI);

const rl = autoMode ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q, fallback = "") =>
  autoMode || !rl
    ? Promise.resolve(fallback)
    : new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));

function runCmd(cmd, { allowFail = false } = {}) {
  try {
    return execSync(cmd, { encoding: "utf-8", stdio: ["inherit", "pipe", "pipe"] });
  } catch (err) {
    if (allowFail) return "";
    console.error(`\n[ERROR] コマンド失敗: ${cmd}`);
    console.error(err.stderr || err.message);
    process.exit(1);
  }
}

function putSecret(name, value) {
  if (!value) return;
  const res = spawnSync("npx", ["wrangler", "secret", "put", name], {
    input: value + "\n",
    encoding: "utf-8",
    stdio: ["pipe", "inherit", "inherit"],
    shell: process.platform === "win32",
  });
  if (res.status !== 0) {
    console.error(`[WARN] シークレット ${name} の登録に失敗しました。`);
  }
}

function parseSavedCredentials() {
  if (!fs.existsSync(".oracle-credentials.txt")) return {};
  const lines = fs.readFileSync(".oracle-credentials.txt", "utf-8").split("\n");
  const out = {};
  for (const line of lines) {
    const m = line.match(/^([A-Z0-9_]+)\s*:\s*(.+)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

async function ensureCloudflareAccountId() {
  const token = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
  if (token) {
    process.env.CLOUDFLARE_API_TOKEN = token;
  }
  const existingAccountId = (process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "").trim();
  if (existingAccountId) {
    process.env.CLOUDFLARE_ACCOUNT_ID = existingAccountId;
    return existingAccountId;
  }
  if (!token) return "";

  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/accounts?per_page=5", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    const firstAccountId = data?.result?.[0]?.id ? String(data.result[0].id).trim() : "";
    if (res.ok && firstAccountId) {
      process.env.CLOUDFLARE_ACCOUNT_ID = firstAccountId;
      console.log(`[INFO] Cloudflare Account ID を自動検出しました: ${firstAccountId}`);
      return firstAccountId;
    }
  } catch {
    // Fall back to wrangler's own config/env handling
  }
  return "";
}

async function main() {
  console.log("====================================================================");
  console.log(`  ⚡ Agentic Error-Tax Oracle v2.0 ${autoMode ? "完全自動デプロイ" : "構築ウィザード"}`);
  console.log("  (Cloudflare Workers + D1 FTS5 + JP実行ツール + pSEO + 全課金レール)");
  console.log("====================================================================\n");

  // 0. Pre-flight check
  console.log("[0/6] 型チェック・ローカル統合テストを実行中...");
  execSync("npm run typecheck && npm test", { stdio: "inherit" });

  // 1. Cloudflare Login & Account Resolution (supports cfat_ Account API Tokens)
  console.log("\n[1/6] Cloudflare認証を確認中...");
  const resolvedAccountId = await ensureCloudflareAccountId();
  if (!process.env.CLOUDFLARE_API_TOKEN) {
    const whoami = runCmd("npx wrangler whoami", { allowFail: true });
    if (!whoami || whoami.includes("not authenticated") || whoami.includes("You are not logged in")) {
      if (autoMode) {
        console.error("[ERROR] --auto モードでは CLOUDFLARE_API_TOKEN が必要です。");
        process.exit(1);
      }
      console.log("ブラウザが開きます。Cloudflareへログイン・許可してください。");
      execSync("npx wrangler login", { stdio: "inherit" });
    }
  } else if (!resolvedAccountId) {
    const whoami = runCmd("npx wrangler whoami", { allowFail: true });
    if (!whoami) {
      console.warn(
        "[WARN] CLOUDFLARE_ACCOUNT_ID の自動検出に失敗しました。Account Settings: Read 権限または CLOUDFLARE_ACCOUNT_ID 設定を確認してください。"
      );
    }
  }

  // 2. D1 Create & Auto-Bind
  console.log("\n[2/6] Cloudflare D1 データベース (error_oracle_db) を準備中...");
  let toml = fs.readFileSync("wrangler.toml", "utf-8");
  if (toml.includes("REPLACE_WITH_YOUR_D1_DATABASE_ID")) {
    const createOut = runCmd("npx wrangler d1 create error_oracle_db", { allowFail: true });
    let dbId = "";
    const m = createOut.match(/database_id\s*=\s*"([a-f0-9-]+)"/i);
    if (m) {
      dbId = m[1];
    } else {
      const listOut = runCmd("npx wrangler d1 list --json", { allowFail: true });
      try {
        const found = JSON.parse(listOut).find((d) => d.name === "error_oracle_db");
        if (found) dbId = found.uuid;
      } catch {}
    }
    if (!dbId) dbId = await ask("D1 database_id を貼り付けてください: ");
    if (!dbId) {
      console.error("[ERROR] D1 database_id を取得できませんでした。");
      process.exit(1);
    }
    toml = toml.replace("REPLACE_WITH_YOUR_D1_DATABASE_ID", dbId);
    fs.writeFileSync("wrangler.toml", toml, "utf-8");
    console.log(`D1 ID (${dbId}) を wrangler.toml へ自動反映しました。`);
  }

  // 3. Safe Schema Migration + Seed
  console.log("\n[3/6] D1スキーマ構築・無停止マイグレーション＆初期パッチ投入中...");
  execSync("node scripts/migrate-db.mjs", { stdio: "inherit" });
  execSync("npx wrangler d1 execute error_oracle_db --remote --yes --file=./seed_patches.sql", { stdio: "inherit" });
  execSync("node scripts/migrate-db.mjs", { stdio: "inherit" });

  // 4. First Deploy & Detect Live URL
  console.log("\n[4/6] 本番環境へデプロイ中...");
  const depOut = runCmd("npx wrangler deploy");
  const urlMatch = depOut.match(/https:\/\/[a-zA-Z0-9.-]+\.workers\.dev/);
  const liveUrl = urlMatch ? urlMatch[0] : "";
  if (liveUrl) {
    let t = fs.readFileSync("wrangler.toml", "utf-8");
    t = t.replace(/PUBLIC_BASE_URL\s*=\s*"[^"]*"/, `PUBLIC_BASE_URL = "${liveUrl}"`);
    fs.writeFileSync("wrangler.toml", t, "utf-8");
    console.log(`本番URL (${liveUrl}) を設定しました。`);
  }

  // 5. Cryptographic Secrets (Reuse if already provisioned)
  console.log("\n[5/6] 課金・管理用シークレット設定を同期中...");
  const saved = parseSavedCredentials();
  let reuseExisting = Boolean(saved.ADMIN_TOKEN && saved.RAPIDAPI_PROXY_SECRET);
  if (reuseExisting && !autoMode) {
    const ans = await ask("既存の .oracle-credentials.txt が見つかりました。シークレットを維持しますか？ [Y/n]: ", "y");
    reuseExisting = ans.toLowerCase() !== "n";
  }

  let adminToken = saved.ADMIN_TOKEN || "";
  let rapidSecret = saved.RAPIDAPI_PROXY_SECRET || "";
  let apifySecret = saved.APIFY_PROXY_SECRET || "";
  let ingestSecret = saved.INGEST_SECRET || "";

  if (!reuseExisting) {
    adminToken = crypto.randomBytes(18).toString("hex");
    rapidSecret = "rapid_" + crypto.randomBytes(20).toString("hex");
    apifySecret = "apify_" + crypto.randomBytes(20).toString("hex");
    ingestSecret = "ingest_" + crypto.randomBytes(20).toString("hex");

    putSecret("ADMIN_TOKEN", adminToken);
    putSecret("RAPIDAPI_PROXY_SECRET", rapidSecret);
    putSecret("APIFY_PROXY_SECRET", apifySecret);
    putSecret("INGEST_SECRET", ingestSecret);
  }

  const optionalEnvSecrets = [
    ["GEMINI_API_KEY", "\n任意：Gemini API Key（スキップはEnter）: "],
    ["STRIPE_WEBHOOK_SECRET", "任意：Stripe Webhook Signing Secret whsec_...（スキップはEnter）: "],
    ["STRIPE_SECRET_KEY", "任意：Stripe Secret Key sk_...（Checkout即時キー画面用・スキップはEnter）: "],
    ["RESEND_API_KEY", "任意：Resend API Key re_...（APIキー自動メール送信用・スキップはEnter）: "],
    ["GITHUB_TOKEN", ""],
  ];

  for (const [envName, promptText] of optionalEnvSecrets) {
    const val = process.env[envName] || (promptText ? await ask(promptText) : "");
    if (val) putSecret(envName, val);
  }

  // 6. Final Deploy & Live Production Smoke Test
  console.log("\n[6/6] 最終デプロイと本番疎通検証を実行中...");
  runCmd("npx wrangler deploy");

  if (liveUrl) {
    execSync(`node scripts/verify-prod.mjs "${liveUrl}" "${rapidSecret}"`, { stdio: "inherit" });
  }

  if (!reuseExisting) {
    const credentialsText = [
      "=== Agentic Error-Tax Oracle v2.0 本番認証情報（厳重保管） ===",
      `PUBLIC_BASE_URL          : ${liveUrl}`,
      `OPENAPI_IMPORT_URL       : ${liveUrl}/openapi.json`,
      `SITEMAP_URL              : ${liveUrl}/sitemap.xml`,
      `MCP_ENDPOINT             : ${liveUrl}/mcp`,
      `STRIPE_WEBHOOK_URL       : ${liveUrl}/webhook/stripe`,
      `STRIPE_SUCCESS_REDIRECT  : ${liveUrl}/v1/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      `ADMIN_DASHBOARD_URL      : ${liveUrl}/admin`,
      `ADMIN_TOKEN              : ${adminToken}`,
      `RAPIDAPI_PROXY_SECRET    : ${rapidSecret}`,
      `APIFY_PROXY_SECRET       : ${apifySecret}`,
      `INGEST_SECRET            : ${ingestSecret}`,
    ].join("\n");

    fs.writeFileSync(".oracle-credentials.txt", credentialsText + "\n", "utf-8");
    console.log("\n" + credentialsText);
    console.log("\n※上記を .oracle-credentials.txt にも保存しました（Gitへコミットしないでください）。");
  }

  console.log("\n🎉 v2.0 の本番デプロイ＆疎通検証が完了しました！");
  if (rl) rl.close();
}

main();

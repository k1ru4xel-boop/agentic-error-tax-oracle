#!/usr/bin/env node
/**
 * AIトークン裁定型・エラー税オラクル 完全自動構築＆デプロイスクリプト
 * 実行: npm install && npm run setup
 */
import { execSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));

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

async function main() {
  console.log("====================================================================");
  console.log("  ⚡ Agentic Error-Tax Oracle 自動構築＆本番デプロイウィザード");
  console.log("  (初期費用0円 / Cloudflare Workers + D1 + RapidAPI/MCP/Apify対応)");
  console.log("====================================================================\n");

  // 1. Cloudflare Login
  console.log("[1/6] Cloudflare無料アカウントの認証状態を確認中...");
  const whoami = runCmd("npx wrangler whoami", { allowFail: true });
  if (!whoami || whoami.includes("not authenticated") || whoami.includes("You are not logged in")) {
    console.log("ブラウザが開きます。Cloudflareへログイン・許可してください。");
    execSync("npx wrangler login", { stdio: "inherit" });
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
    toml = toml.replace("REPLACE_WITH_YOUR_D1_DATABASE_ID", dbId);
    fs.writeFileSync("wrangler.toml", toml, "utf-8");
    console.log(`D1 ID (${dbId}) を wrangler.toml へ自動反映しました。`);
  }

  // 3. Apply Schema + Day-0 Verified Patch Corpus
  console.log("\n[3/6] テーブル作成＆初期検証済みパッチ(20種)を投入中...");
  execSync("npx wrangler d1 execute error_oracle_db --remote --file=./schema.sql", { stdio: "inherit" });
  execSync("npx wrangler d1 execute error_oracle_db --remote --file=./seed_patches.sql", { stdio: "inherit" });

  // 4. First Deploy & Detect Live URL
  console.log("\n[4/6] 本番環境へ初回デプロイ中...");
  const depOut = runCmd("npx wrangler deploy");
  const urlMatch = depOut.match(/https:\/\/[a-zA-Z0-9.-]+\.workers\.dev/);
  const liveUrl = urlMatch ? urlMatch[0] : "";
  if (liveUrl) {
    let t = fs.readFileSync("wrangler.toml", "utf-8");
    t = t.replace(/PUBLIC_BASE_URL\s*=\s*"[^"]*"/, `PUBLIC_BASE_URL = "${liveUrl}"`);
    fs.writeFileSync("wrangler.toml", t, "utf-8");
    console.log(`本番URL (${liveUrl}) を設定しました。`);
  }

  // 5. Generate Cryptographic Secrets for All Automated Payout Rails
  console.log("\n[5/6] 無人課金レール用シークレットを自動生成＆登録します...");
  const adminToken = crypto.randomBytes(18).toString("hex");
  const rapidSecret = "rapid_" + crypto.randomBytes(20).toString("hex");
  const apifySecret = "apify_" + crypto.randomBytes(20).toString("hex");
  const ingestSecret = "ingest_" + crypto.randomBytes(20).toString("hex");

  putSecret("ADMIN_TOKEN", adminToken);
  putSecret("RAPIDAPI_PROXY_SECRET", rapidSecret);
  putSecret("APIFY_PROXY_SECRET", apifySecret);
  putSecret("INGEST_SECRET", ingestSecret);

  const geminiKey = await ask("\n任意：Gemini API Key（無料枠・未知エラー自動解決＆OSS採取用）[スキップはEnter]: ");
  if (geminiKey) putSecret("GEMINI_API_KEY", geminiKey);

  // 6. Final Deploy & Smoke Test
  console.log("\n[6/6] 最終デプロイと動作検証を実行中...");
  runCmd("npx wrangler deploy");

  if (liveUrl) {
    try {
      const testRes = await fetch(`${liveUrl}/v1/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-RapidAPI-Proxy-Secret": rapidSecret,
        },
        body: JSON.stringify({
          ecosystem: "node",
          package_name: "next",
          error_message: "Route used params.id. params should be awaited before using its properties",
        }),
      });
      const testJson = await testRes.json();
      console.log("動作検証結果:", testJson.status, "/ match_score:", testJson.match_score);
    } catch {
      console.log("動作検証は公開ページのテストボタンから確認できます。");
    }
  }

  const credentialsText = [
    "=== Agentic Error-Tax Oracle 本番認証情報（厳重保管） ===",
    `PUBLIC_BASE_URL       : ${liveUrl}`,
    `OPENAPI_IMPORT_URL    : ${liveUrl}/openapi.json`,
    `MCP_ENDPOINT          : ${liveUrl}/mcp`,
    `ADMIN_DASHBOARD_URL   : ${liveUrl}/admin`,
    `ADMIN_TOKEN           : ${adminToken}`,
    `RAPIDAPI_PROXY_SECRET : ${rapidSecret}`,
    `APIFY_PROXY_SECRET    : ${apifySecret}`,
    `INGEST_SECRET         : ${ingestSecret}`,
  ].join("\n");

  fs.writeFileSync(".oracle-credentials.txt", credentialsText + "\n", "utf-8");

  console.log("\n====================================================================");
  console.log("  🎉 無人エラー税オラクルの本番稼働が完了しました！");
  console.log("====================================================================");
  console.log(credentialsText);
  console.log("\n※上記を .oracle-credentials.txt にも保存しました（Gitへコミットしないでください）。");
  console.log("※次の5分作業（銀行口座への自動着金レール接続）は LAUNCH_GUIDE_JP.md を参照してください。");
  rl.close();
}

main();

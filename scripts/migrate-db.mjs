#!/usr/bin/env node
/**
 * 既存の v1 Cloudflare D1 (error_oracle_db) をダウンタイム・データ損失なしで
 * 最新スキーマ（FTS5・ライフサイクル・Stripe冪等性・月次リセット・x402・フィードバック）へ安全移行するスクリプト
 *
 * 実行:
 *   node scripts/migrate-db.mjs           # リモート (--remote) を移行
 *   node scripts/migrate-db.mjs --local   # ローカル (--local) を移行
 */
import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isLocal = process.argv.includes("--local");
const targetFlag = isLocal ? "--local" : "--remote";
const dbName = process.env.D1_DB_NAME || "error_oracle_db";

async function ensureCloudflareAccountId() {
  if (isLocal) return;
  if (process.env.CLOUDFLARE_API_TOKEN) {
    process.env.CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN.trim();
  }
  if (process.env.CLOUDFLARE_ACCOUNT_ID) {
    process.env.CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID.trim();
    return;
  }
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return;
  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/accounts?per_page=5", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    const acctId = data?.result?.[0]?.id;
    if (acctId) {
      process.env.CLOUDFLARE_ACCOUNT_ID = acctId;
      console.log(`[migrate] Auto-detected Cloudflare Account ID (${acctId.slice(0, 6)}...)`);
    }
  } catch {
    // Let wrangler handle fallback auth
  }
}

function parseWranglerJson(stdoutText) {
  const trimmed = String(stdoutText || "").trim();
  if (!trimmed) {
    throw new Error("Wrangler D1 command returned empty output");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Scan candidate '[' or '{' positions in case CLI banners or spinners precede JSON
    for (let idx = 0; idx < trimmed.length; idx++) {
      const ch = trimmed[idx];
      if (ch !== "[" && ch !== "{") continue;
      if (idx > 0 && trimmed[idx - 1] !== "\n" && trimmed[idx - 1] !== "\r") continue;
      try {
        return JSON.parse(trimmed.slice(idx));
      } catch {
        // Keep scanning
      }
    }
    const firstBracket = trimmed.indexOf("[");
    if (firstBracket >= 0) {
      return JSON.parse(trimmed.slice(firstBracket));
    }
    throw new Error(`Could not parse Wrangler D1 JSON output: ${trimmed.slice(0, 300)}`);
  }
}

function runD1Command(sql) {
  const res = spawnSync(
    "npx",
    ["wrangler", "d1", "execute", dbName, targetFlag, "--yes", "--command", sql, "--json"],
    {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      shell: process.platform === "win32",
    }
  );
  if (res.status !== 0) {
    throw new Error(
      `Wrangler D1 command failed (${res.status}): ${res.stderr || res.stdout || "unknown error"}`
    );
  }
  return parseWranglerJson(res.stdout);
}

function runD1BatchFile(sql) {
  const tmpFile = path.join(os.tmpdir(), `eto_mig_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
  fs.writeFileSync(tmpFile, sql, "utf-8");
  try {
    execSync(`npx wrangler d1 execute ${dbName} ${targetFlag} --yes --file="${tmpFile}"`, {
      stdio: "inherit",
      env: process.env,
    });
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

function getColumns(table) {
  const res = runD1Command(`PRAGMA table_info(${table});`);
  const rows = res?.[0]?.results || [];
  return new Set(rows.map((r) => String(r.name)));
}

function addColumnIfMissing(table, cols, name, definition) {
  if (cols.has(name)) return false;
  console.log(`[migrate] Adding column ${table}.${name}...`);
  runD1Command(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition};`);
  return true;
}

async function main() {
  await ensureCloudflareAccountId();
  console.log(`[migrate] Checking ${dbName} (${targetFlag})...`);

  const patchCols = getColumns("error_patches");
  if (patchCols.size === 0) {
    console.log("[migrate] Table error_patches not found. Applying full schema.sql...");
    execSync(`npx wrangler d1 execute ${dbName} ${targetFlag} --yes --file=./schema.sql`, {
      stdio: "inherit",
      env: process.env,
    });
    return;
  }

  addColumnIfMissing("error_patches", patchCols, "slug", "TEXT DEFAULT ''");
  addColumnIfMissing("error_patches", patchCols, "lifecycle", "TEXT NOT NULL DEFAULT 'seed'");
  addColumnIfMissing("error_patches", patchCols, "feedback_pos", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("error_patches", patchCols, "feedback_neg", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("error_patches", patchCols, "last_hit_at", "INTEGER DEFAULT 0");

  const queueCols = getColumns("unknown_error_queue");
  addColumnIfMissing("unknown_error_queue", queueCols, "unique_callers", "INTEGER NOT NULL DEFAULT 1");
  addColumnIfMissing("unknown_error_queue", queueCols, "attempt_count", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("unknown_error_queue", queueCols, "next_retry_at", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("unknown_error_queue", queueCols, "last_error_note", "TEXT DEFAULT ''");

  const keyCols = getColumns("api_keys");
  addColumnIfMissing("api_keys", keyCols, "period_start", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("api_keys", keyCols, "stripe_checkout_session_id", "TEXT DEFAULT ''");

  const billCols = getColumns("billing_events");
  addColumnIfMissing("billing_events", billCols, "caller_hash", "TEXT DEFAULT ''");
  addColumnIfMissing("billing_events", billCols, "fingerprint", "TEXT DEFAULT ''");
  addColumnIfMissing("billing_events", billCols, "latency_ms", "INTEGER DEFAULT 0");
  addColumnIfMissing("billing_events", billCols, "meta", "TEXT DEFAULT ''");

  console.log("[migrate] Ensuring new tables, indexes, backfills, FTS5 rebuild, and sync triggers...");
  runD1BatchFile(`
    CREATE TABLE IF NOT EXISTS x402_receipts (
      payment_hash TEXT PRIMARY KEY,
      payer TEXT DEFAULT '',
      amount_atomic TEXT NOT NULL,
      network TEXT NOT NULL,
      verified_via TEXT NOT NULL,
      tx_hash TEXT DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS resolution_feedback (
      resolution_id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      caller_hash TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS watch_repos (
      repo TEXT PRIMARY KEY,
      ecosystem TEXT NOT NULL,
      pkg TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'seed',
      patches_inserted INTEGER NOT NULL DEFAULT 0,
      hit_yield INTEGER NOT NULL DEFAULT 0,
      fail_streak INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      last_harvest_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_by TEXT NOT NULL DEFAULT 'system',
      reason TEXT DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS profit_strategies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hypothesis TEXT NOT NULL,
      action_type TEXT NOT NULL,
      payload_json TEXT DEFAULT '',
      expected_impact TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'proposed',
      pr_or_issue_url TEXT DEFAULT '',
      metrics_snapshot TEXT DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_patches_slug ON error_patches(ecosystem, slug);
    CREATE INDEX IF NOT EXISTS idx_patches_lifecycle ON error_patches(verified, lifecycle, hit_count DESC);
    CREATE INDEX IF NOT EXISTS idx_queue_demand ON unknown_error_queue(status, next_retry_at, demand_count DESC);
    CREATE INDEX IF NOT EXISTS idx_billing_fp ON billing_events(fingerprint, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_billing_events_rail_created ON billing_events(rail, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_watch_repos_active ON watch_repos(active, last_harvest_at ASC);
    CREATE INDEX IF NOT EXISTS idx_profit_strategies_created ON profit_strategies(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_feedback_fp ON resolution_feedback(fingerprint, caller_hash, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_session ON api_keys(stripe_checkout_session_id) WHERE stripe_checkout_session_id != '';

    DROP TRIGGER IF EXISTS error_patches_ai;
    DROP TRIGGER IF EXISTS error_patches_ad;
    DROP TRIGGER IF EXISTS error_patches_au;
    DROP TABLE IF EXISTS error_patches_fts;

    UPDATE error_patches SET slug = lower(replace(replace(fingerprint, 'seed_', ''), '_', '-')) WHERE slug = '' OR slug IS NULL;
    UPDATE api_keys SET period_start = created_at WHERE period_start = 0;

    CREATE VIRTUAL TABLE error_patches_fts USING fts5(
      package_name,
      error_code,
      error_pattern,
      keywords,
      root_cause,
      fix_summary,
      content='error_patches',
      content_rowid='id',
      tokenize='unicode61'
    );
    INSERT INTO error_patches_fts(error_patches_fts) VALUES ('rebuild');

    CREATE TRIGGER error_patches_ai AFTER INSERT ON error_patches BEGIN
      INSERT INTO error_patches_fts(rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
      VALUES (new.id, new.package_name, new.error_code, new.error_pattern, new.keywords, new.root_cause, new.fix_summary);
    END;
    CREATE TRIGGER error_patches_ad AFTER DELETE ON error_patches BEGIN
      INSERT INTO error_patches_fts(error_patches_fts, rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
      VALUES ('delete', old.id, old.package_name, old.error_code, old.error_pattern, old.keywords, old.root_cause, old.fix_summary);
    END;
    CREATE TRIGGER error_patches_au AFTER UPDATE ON error_patches BEGIN
      INSERT INTO error_patches_fts(error_patches_fts, rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
      VALUES ('delete', old.id, old.package_name, old.error_code, old.error_pattern, old.keywords, old.root_cause, old.fix_summary);
      INSERT INTO error_patches_fts(rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
      VALUES (new.id, new.package_name, new.error_code, new.error_pattern, new.keywords, new.root_cause, new.fix_summary);
    END;
  `);

  const x402Cols = getColumns("x402_receipts");
  addColumnIfMissing("x402_receipts", x402Cols, "tx_hash", "TEXT DEFAULT ''");

  console.log("[migrate] Migration completed cleanly!");
}

main();

-- 1. 検証済みエラー回避パッチDB（コア資産＋進化ライフサイクル＋pSEOスラッグ）
CREATE TABLE IF NOT EXISTS error_patches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT UNIQUE NOT NULL,
  slug TEXT DEFAULT '',
  ecosystem TEXT NOT NULL,           -- 'node' | 'python' | 'cloudflare' | 'jp-api' | 'web'
  package_name TEXT NOT NULL,
  version_range TEXT DEFAULT '*',
  error_code TEXT DEFAULT '',
  error_pattern TEXT NOT NULL,       -- 正規化済みエラー文字列
  root_cause TEXT NOT NULL,
  fix_summary TEXT NOT NULL,
  patch_code TEXT NOT NULL,          -- AIエージェントがそのまま適用できるコード/diff
  workaround_cmd TEXT DEFAULT '',    -- CLIコマンド（任意）
  keywords TEXT NOT NULL,            -- 検索用スペース区切りトークン（日本語N-gram含む）
  confidence REAL DEFAULT 0.9,
  verified INTEGER DEFAULT 1,        -- 1=有効・検証済み, 0=淘汰/アーカイブ
  lifecycle TEXT NOT NULL DEFAULT 'seed', -- 'seed' | 'candidate' | 'promoted' | 'dormant'
  source_url TEXT DEFAULT '',
  avg_tokens_saved INTEGER DEFAULT 4500,
  hit_count INTEGER DEFAULT 0,
  feedback_pos INTEGER NOT NULL DEFAULT 0,
  feedback_neg INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- FTS5 全文検索インデックス（10万件規模でも数msでBM25検索可能）
CREATE VIRTUAL TABLE IF NOT EXISTS error_patches_fts USING fts5(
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

CREATE TRIGGER IF NOT EXISTS error_patches_ai AFTER INSERT ON error_patches BEGIN
  INSERT INTO error_patches_fts(rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
  VALUES (new.id, new.package_name, new.error_code, new.error_pattern, new.keywords, new.root_cause, new.fix_summary);
END;

CREATE TRIGGER IF NOT EXISTS error_patches_ad AFTER DELETE ON error_patches BEGIN
  INSERT INTO error_patches_fts(error_patches_fts, rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
  VALUES ('delete', old.id, old.package_name, old.error_code, old.error_pattern, old.keywords, old.root_cause, old.fix_summary);
END;

CREATE TRIGGER IF NOT EXISTS error_patches_au AFTER UPDATE ON error_patches BEGIN
  INSERT INTO error_patches_fts(error_patches_fts, rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
  VALUES ('delete', old.id, old.package_name, old.error_code, old.error_pattern, old.keywords, old.root_cause, old.fix_summary);
  INSERT INTO error_patches_fts(rowid, package_name, error_code, error_pattern, keywords, root_cause, fix_summary)
  VALUES (new.id, new.package_name, new.error_code, new.error_pattern, new.keywords, new.root_cause, new.fix_summary);
END;

-- 2. 自己増殖キュー（スターベーション防止：試行回数＋指数バックオフ付き）
CREATE TABLE IF NOT EXISTS unknown_error_queue (
  fingerprint TEXT PRIMARY KEY,
  ecosystem TEXT DEFAULT 'unknown',
  package_name TEXT DEFAULT 'unknown',
  package_version TEXT DEFAULT '',
  error_code TEXT DEFAULT '',
  normalized_error TEXT NOT NULL,
  raw_sample TEXT NOT NULL,
  demand_count INTEGER DEFAULT 1,
  unique_callers INTEGER NOT NULL DEFAULT 1,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error_note TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',     -- 'pending' | 'resolved' | 'ignored'
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- 3. 直接API課金キー管理（Stripe Webhook冪等性・月次自動リセット・買い切りクレジットパック対応）
CREATE TABLE IF NOT EXISTS api_keys (
  api_key TEXT PRIMARY KEY,
  owner_email TEXT DEFAULT '',
  plan TEXT NOT NULL DEFAULT 'pro',  -- 'pro' | 'enterprise' | 'credits'
  monthly_limit INTEGER DEFAULT 50000,
  usage_count INTEGER DEFAULT 0,
  period_start INTEGER NOT NULL DEFAULT 0,
  stripe_customer_id TEXT DEFAULT '',
  stripe_subscription_id TEXT DEFAULT '',
  stripe_checkout_session_id TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- 4. 無料お試し枠のIPハッシュ単位レート制限（日次・古いレコードはCronで自動削除）
CREATE TABLE IF NOT EXISTS free_quota_usage (
  bucket_key TEXT PRIMARY KEY,       -- '<ip_hash>:<YYYY-MM-DD>'
  req_count INTEGER DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 5. x402 支払いレシート（リプレイ攻撃防止・Txハッシュ記録）
CREATE TABLE IF NOT EXISTS x402_receipts (
  payment_hash TEXT PRIMARY KEY,
  payer TEXT DEFAULT '',
  amount_atomic TEXT NOT NULL,
  network TEXT NOT NULL,
  verified_via TEXT NOT NULL,        -- 'facilitator' | 'onchain_tx'
  tx_hash TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

-- 6. 解決フィードバック（暗黙の再問い合わせ検知＋明示フィードバックで淘汰判定）
CREATE TABLE IF NOT EXISTS resolution_feedback (
  resolution_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  caller_hash TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'helpful' | 'failed'
  created_at INTEGER NOT NULL
);

-- 7. 収益・利用テレメトリ（課金レール・ユニークCaller・パッチ別追跡）
CREATE TABLE IF NOT EXISTS billing_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rail TEXT NOT NULL,                -- 'rapidapi' | 'apify' | 'stripe_key' | 'x402' | 'free' | 'blocked_402' | 'checkout_start' | 'stripe_paid'
  endpoint TEXT NOT NULL,
  caller_hash TEXT DEFAULT '',
  fingerprint TEXT DEFAULT '',
  matched INTEGER NOT NULL DEFAULT 0,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER DEFAULT 0,
  meta TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_billing_events_rail_created ON billing_events(rail, created_at DESC);

-- 8. 動的ターゲットリポジトリ watchlist（需要発見・ヒット率追跡・自動淘汰）
CREATE TABLE IF NOT EXISTS watch_repos (
  repo TEXT PRIMARY KEY,
  ecosystem TEXT NOT NULL,
  pkg TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'seed', -- 'seed' | 'auto_discovery' | 'ai_strategist'
  patches_inserted INTEGER NOT NULL DEFAULT 0,
  hit_yield INTEGER NOT NULL DEFAULT 0,
  fail_streak INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  last_harvest_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_watch_repos_active ON watch_repos(active, last_harvest_at ASC);

-- 9. 自律収益チューニング設定（A/BテストCTA、Adaptive無料枠などの安全境界付きパラメータ）
CREATE TABLE IF NOT EXISTS runtime_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'system',
  reason TEXT DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- 10. AI Profit Strategist 仮説・実行ログ
CREATE TABLE IF NOT EXISTS profit_strategies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hypothesis TEXT NOT NULL,
  action_type TEXT NOT NULL,           -- 'config_tune' | 'watchlist_update' | 'seed_patch' | 'pr_proposal' | 'issue_proposal'
  payload_json TEXT DEFAULT '',
  expected_impact TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'proposed', -- 'applied' | 'proposed' | 'pr_opened' | 'issue_opened' | 'rejected'
  pr_or_issue_url TEXT DEFAULT '',
  metrics_snapshot TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_profit_strategies_created ON profit_strategies(created_at DESC);

-- 8. ハーベスター稼働・淘汰ログ
CREATE TABLE IF NOT EXISTS harvest_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  inserted_count INTEGER DEFAULT 0,
  resolved_queue_count INTEGER DEFAULT 0,
  note TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_patches_pkg ON error_patches(package_name, error_code);
CREATE INDEX IF NOT EXISTS idx_patches_eco ON error_patches(ecosystem, hit_count DESC);
CREATE INDEX IF NOT EXISTS idx_patches_slug ON error_patches(ecosystem, slug);
CREATE INDEX IF NOT EXISTS idx_patches_lifecycle ON error_patches(verified, lifecycle, hit_count DESC);
CREATE INDEX IF NOT EXISTS idx_queue_demand ON unknown_error_queue(status, next_retry_at, demand_count DESC);
CREATE INDEX IF NOT EXISTS idx_billing_rail ON billing_events(rail, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_fp ON billing_events(fingerprint, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_fp ON resolution_feedback(fingerprint, caller_hash, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_session ON api_keys(stripe_checkout_session_id) WHERE stripe_checkout_session_id != '';

-- 1. 検証済みエラー回避パッチDB（コア資産）
CREATE TABLE IF NOT EXISTS error_patches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT UNIQUE NOT NULL,
  ecosystem TEXT NOT NULL,           -- 'node' | 'python' | 'cloudflare' | 'jp-api' | 'web'
  package_name TEXT NOT NULL,
  version_range TEXT DEFAULT '*',
  error_code TEXT DEFAULT '',
  error_pattern TEXT NOT NULL,       -- 正規化済みエラー文字列
  root_cause TEXT NOT NULL,
  fix_summary TEXT NOT NULL,
  patch_code TEXT NOT NULL,          -- AIエージェントがそのまま適用できるコード/diff
  workaround_cmd TEXT DEFAULT '',    -- CLIコマンド（任意）
  keywords TEXT NOT NULL,            -- 検索用スペース区切りトークン
  confidence REAL DEFAULT 0.9,
  verified INTEGER DEFAULT 1,        -- 1=検証済み
  source_url TEXT DEFAULT '',
  avg_tokens_saved INTEGER DEFAULT 4500,
  hit_count INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 2. 自己増殖キュー（他人のAIが叩いて未解決だったエラーを自動蓄積・需要順に自動解決）
CREATE TABLE IF NOT EXISTS unknown_error_queue (
  fingerprint TEXT PRIMARY KEY,
  ecosystem TEXT DEFAULT 'unknown',
  package_name TEXT DEFAULT 'unknown',
  package_version TEXT DEFAULT '',
  error_code TEXT DEFAULT '',
  normalized_error TEXT NOT NULL,
  raw_sample TEXT NOT NULL,
  demand_count INTEGER DEFAULT 1,
  status TEXT DEFAULT 'pending',     -- 'pending' | 'resolved' | 'ignored'
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- 3. 直接API課金キー管理（Stripe Webhook自動発行＆解約停止）
CREATE TABLE IF NOT EXISTS api_keys (
  api_key TEXT PRIMARY KEY,
  owner_email TEXT DEFAULT '',
  plan TEXT NOT NULL DEFAULT 'pro',  -- 'pro' | 'enterprise'
  monthly_limit INTEGER DEFAULT 50000,
  usage_count INTEGER DEFAULT 0,
  stripe_customer_id TEXT DEFAULT '',
  stripe_subscription_id TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- 4. 無料お試し枠のIPハッシュ単位レート制限（日次）
CREATE TABLE IF NOT EXISTS free_quota_usage (
  bucket_key TEXT PRIMARY KEY,       -- '<ip_hash>:<YYYY-MM-DD>'
  req_count INTEGER DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 5. 収益・利用テレメトリ（課金レール別カウント）
CREATE TABLE IF NOT EXISTS billing_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rail TEXT NOT NULL,                -- 'rapidapi' | 'apify' | 'stripe_key' | 'x402' | 'free' | 'blocked_402'
  endpoint TEXT NOT NULL,
  matched INTEGER NOT NULL DEFAULT 0,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 6. ハーベスター稼働ログ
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
CREATE INDEX IF NOT EXISTS idx_queue_demand ON unknown_error_queue(status, demand_count DESC);
CREATE INDEX IF NOT EXISTS idx_billing_rail ON billing_events(rail, created_at DESC);

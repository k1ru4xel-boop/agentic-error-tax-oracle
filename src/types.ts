export interface Env {
  DB: D1Database;
  PUBLIC_BASE_URL: string;
  ORACLE_NAME: string;
  FREE_DAILY_QUOTA: string;
  PRICE_PER_CALL_USD: string;
  RAPIDAPI_LISTING_URL?: string;
  APIFY_ACTOR_URL?: string;
  STRIPE_PAYMENT_LINK?: string;
  STRIPE_CREDITS_PAYMENT_LINK?: string;
  STRIPE_PRO_PRICE_ID?: string;
  STRIPE_CREDITS_PRICE_ID?: string;
  STRIPE_PRO_PRICE_JPY?: string;
  STRIPE_PRO_PRICE_USD?: string;
  STRIPE_CREDITS_PRICE_JPY?: string;
  STRIPE_CREDITS_PRICE_USD?: string;
  STRIPE_CREDITS_CALLS?: string;
  X402_PAY_TO_ADDRESS?: string;
  X402_NETWORK?: string;
  X402_FACILITATOR_URL?: string;

  // Secrets (wrangler secret put で登録)
  ADMIN_TOKEN?: string;            // 管理ダッシュボード＆手動実行認証
  RAPIDAPI_PROXY_SECRET?: string;  // RapidAPI自動課金・自動出金レール認証用
  APIFY_PROXY_SECRET?: string;     // Apify Store Pay-Per-Event ラッパー認証用
  INGEST_SECRET?: string;          // GitHub Actions無人ハーベスター署名検証用
  GEMINI_API_KEY?: string;         // 任意：無料枠LLMで未知エラー・Issueから最小パッチ自動抽出
  GITHUB_TOKEN?: string;           // 任意：GitHub API上限を60/h -> 5000/hへ拡張
  STRIPE_WEBHOOK_SECRET?: string;  // 任意：直接Stripe課金時のAPIキー自動発行用
  STRIPE_SECRET_KEY?: string;      // 任意：Checkoutセッション作成＆完了画面での即時APIキー照会用
  RESEND_API_KEY?: string;         // 任意：Stripe決済完了時に購入者へAPIキーを自動メール送信
  MAIL_FROM?: string;              // 任意：送信元メールアドレス (例: Oracle <noreply@yourdomain.com>)
  TOKUSHOHO_SELLER?: string;       // 任意：特定商取引法表記の販売業者/責任者名
  TOKUSHOHO_ADDRESS?: string;      // 任意：特定商取引法表記の所在地
  TOKUSHOHO_PHONE?: string;        // 任意：特定商取引法表記の電話番号
  TOKUSHOHO_EMAIL?: string;        // 任意：特定商取引法表記の問い合わせメールアドレス
  INDEXNOW_KEY?: string;           // 任意：IndexNow API キー（新規パッチ追加時に検索エンジンへ自動通知）
}

export interface ErrorPatchRow {
  id: number;
  fingerprint: string;
  slug: string;
  ecosystem: string;
  package_name: string;
  version_range: string;
  error_code: string;
  error_pattern: string;
  root_cause: string;
  fix_summary: string;
  patch_code: string;
  workaround_cmd: string;
  keywords: string;
  confidence: number;
  verified: number;
  lifecycle: string;
  source_url: string;
  avg_tokens_saved: number;
  hit_count: number;
  feedback_pos: number;
  feedback_neg: number;
  last_hit_at: number;
  created_at: number;
  updated_at: number;
}

export interface QueueRow {
  fingerprint: string;
  ecosystem: string;
  package_name: string;
  package_version: string;
  error_code: string;
  normalized_error: string;
  raw_sample: string;
  demand_count: number;
  unique_callers: number;
  attempt_count: number;
  next_retry_at: number;
  last_error_note: string;
  status: string;
  first_seen_at: number;
  last_seen_at: number;
}

export type BillingRail =
  | "rapidapi"
  | "apify"
  | "stripe_key"
  | "x402"
  | "free"
  | "blocked_402"
  | "checkout_start"
  | "stripe_paid";

export type CtaVariant = "roi_first" | "credits_first" | "pay_as_you_go";

export interface WatchRepoRow {
  repo: string;
  ecosystem: string;
  pkg: string;
  source: string;
  patches_inserted: number;
  hit_yield: number;
  fail_streak: number;
  active: number;
  last_harvest_at: number;
  created_at: number;
}

export interface RuntimeConfigRow {
  key: string;
  value: string;
  updated_by: string;
  reason: string;
  updated_at: number;
}

export interface ProfitStrategyRow {
  id: number;
  hypothesis: string;
  action_type: string;
  payload_json: string;
  expected_impact: string;
  status: string;
  pr_or_issue_url: string;
  metrics_snapshot: string;
  created_at: number;
}

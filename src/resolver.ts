import { BillingRail, Env, ErrorPatchRow } from "./types";
import {
  computeErrorFingerprint,
  extractKeywords,
  jsonResponse,
  sha256Hex,
  timingSafeEqual,
} from "./utils";

export interface ResolveInput {
  error_message: string;
  ecosystem?: string;
  package_name?: string;
  package_version?: string;
  error_code?: string;
}

export interface AuthResult {
  allowed: boolean;
  rail: BillingRail;
  remainingFree?: number;
}

/**
 * 4つの無人課金レールを統合認証する：
 * 1) RapidAPI Marketplace（検索・課金・銀行自動振込まで完全無人）
 * 2) Apify Store Pay-Per-Event ラッパー（検索・従量課金・自動出金）
 * 3) Stripe経由の直接有料APIキー
 * 4) x402 / 無料お試し枠（超過時は標準HTTP 402 Payment Required返却）
 */
export async function authenticateRequest(request: Request, env: Env): Promise<AuthResult> {
  // Rail 1: RapidAPI Marketplace Proxy Secret
  const rapidSecret = request.headers.get("X-RapidAPI-Proxy-Secret");
  if (rapidSecret && env.RAPIDAPI_PROXY_SECRET && timingSafeEqual(rapidSecret, env.RAPIDAPI_PROXY_SECRET)) {
    return { allowed: true, rail: "rapidapi" };
  }

  // Rail 2: Apify Store Actor Wrapper Secret
  const apifySecret = request.headers.get("X-Apify-Secret");
  if (apifySecret && env.APIFY_PROXY_SECRET && timingSafeEqual(apifySecret, env.APIFY_PROXY_SECRET)) {
    return { allowed: true, rail: "apify" };
  }

  // Rail 3: Direct Paid API Key (Stripe Webhook自動発行)
  const apiKey = request.headers.get("X-API-Key") || new URL(request.url).searchParams.get("api_key");
  if (apiKey) {
    const keyRow = await env.DB.prepare(
      "SELECT monthly_limit, usage_count, active FROM api_keys WHERE api_key = ?"
    )
      .bind(apiKey)
      .first<{ monthly_limit: number; usage_count: number; active: number }>();

    if (keyRow && keyRow.active === 1 && keyRow.usage_count < keyRow.monthly_limit) {
      await env.DB.prepare("UPDATE api_keys SET usage_count = usage_count + 1 WHERE api_key = ?")
        .bind(apiKey)
        .run();
      return { allowed: true, rail: "stripe_key" };
    }
    return { allowed: false, rail: "blocked_402", remainingFree: 0 };
  }

  // Rail 4: Free Daily Sandbox Quota (for AI agent discovery & evaluation)
  const freeQuota = Math.max(0, Number(env.FREE_DAILY_QUOTA || "5"));
  if (freeQuota === 0) {
    return { allowed: false, rail: "blocked_402", remainingFree: 0 };
  }

  const clientIp = request.headers.get("CF-Connecting-IP") || "anon";
  const today = new Date().toISOString().slice(0, 10);
  const ipHash = (await sha256Hex(`${clientIp}|${today}`)).slice(0, 20);
  const bucketKey = `${ipHash}:${today}`;

  const row = await env.DB.prepare("SELECT req_count FROM free_quota_usage WHERE bucket_key = ?")
    .bind(bucketKey)
    .first<{ req_count: number }>();

  const current = Number(row?.req_count || 0);
  if (current >= freeQuota) {
    return { allowed: false, rail: "blocked_402", remainingFree: 0 };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO free_quota_usage (bucket_key, req_count, updated_at) VALUES (?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET req_count = req_count + 1, updated_at = excluded.updated_at`
  )
    .bind(bucketKey, nowSec)
    .run();

  return { allowed: true, rail: "free", remainingFree: Math.max(0, freeQuota - (current + 1)) };
}

export function buildPaymentRequiredResponse(env: Env): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const priceUsd = env.PRICE_PER_CALL_USD || "0.03";

  // x402 + RapidAPI + Stripe 互換の機械可読HTTP 402ペイロード
  return jsonResponse(
    {
      error: "Payment Required",
      code: "ERR_QUOTA_EXCEEDED_402",
      economics: {
        price_per_resolution_usd: Number(priceUsd),
        avg_llm_tokens_saved: 4800,
        estimated_token_cost_saved_usd: 0.15,
        roi_note: "Paying $0.03 avoids ~3-8 failed LLM retry loops (~$0.15-$0.50 in tokens).",
      },
      payment_rails: {
        rapidapi_marketplace: env.RAPIDAPI_LISTING_URL || `${baseUrl}/#connect`,
        apify_store: env.APIFY_ACTOR_URL || null,
        stripe_api_key_checkout: env.STRIPE_PAYMENT_LINK || `${baseUrl}/#connect`,
        x402: env.X402_PAY_TO_ADDRESS
          ? {
              scheme: "exact",
              network: env.X402_NETWORK || "base",
              maxAmountRequired: "30000", // 0.03 USDC (6 decimals)
              payTo: env.X402_PAY_TO_ADDRESS,
              asset: "USDC",
            }
          : null,
      },
    },
    402,
    {
      "X-Payment-Required": "true",
      "X-Price-USD": priceUsd,
    }
  );
}

/**
 * コア解決ロジック：
 * 1) 完全フィンガープリント一致
 * 2) パッケージ名・エラーコード・トークン重複スコアリングによる高速ファジー一致
 * 3) 未一致時は自己増殖キュー（unknown_error_queue）へ自動投入して無人学習予約
 */
export async function resolveErrorCore(
  env: Env,
  input: ResolveInput,
  rail: BillingRail,
  endpoint: string
) {
  const nowSec = Math.floor(Date.now() / 1000);
  const eco = (input.ecosystem || "").trim().toLowerCase();
  const pkg = (input.package_name || "").trim().toLowerCase();
  const errCode = (input.error_code || "").trim().toUpperCase();
  const rawMsg = String(input.error_message || "").trim();

  const { fingerprint, normalized } = await computeErrorFingerprint(eco, pkg, errCode, rawMsg);

  // Stage 1: Exact fingerprint hit
  let bestPatch: ErrorPatchRow | null = await env.DB.prepare(
    "SELECT * FROM error_patches WHERE fingerprint = ? AND verified = 1 LIMIT 1"
  )
    .bind(fingerprint)
    .first<ErrorPatchRow>();
  let matchScore = bestPatch ? 1.0 : 0;

  // Stage 2: Candidate pool scoring (package / error_code / keyword token overlap)
  if (!bestPatch) {
    const queryTokens = extractKeywords(`${pkg} ${errCode} ${rawMsg}`);
    const candidates = await env.DB.prepare(
      `SELECT * FROM error_patches WHERE verified = 1
       ORDER BY (CASE WHEN lower(package_name) = ? THEN 2 WHEN lower(ecosystem) = ? THEN 1 ELSE 0 END) DESC,
                hit_count DESC
       LIMIT 120`
    )
      .bind(pkg || "__none__", eco || "__none__")
      .all<ErrorPatchRow>();

    let topScore = 0;
    let topRow: ErrorPatchRow | null = null;

    for (const row of candidates.results || []) {
      let score = 0;
      const rowPkg = row.package_name.toLowerCase();
      const rowCode = row.error_code.toUpperCase();
      const rowKwSet = new Set(row.keywords.toLowerCase().split(/\s+/).filter(Boolean));
      const rowPat = row.error_pattern.toLowerCase();

      if (pkg && (rowPkg === pkg || rowPkg.includes(pkg) || pkg.includes(rowPkg))) score += 0.30;
      if (errCode && rowCode && rowCode === errCode) score += 0.45;
      if (normalized && (normalized.includes(rowPat.slice(0, 36)) || rowPat.includes(normalized.slice(0, 36)))) {
        score += 0.45;
      }

      if (queryTokens.length > 0 && rowKwSet.size > 0) {
        let overlap = 0;
        for (const t of queryTokens) {
          if (rowKwSet.has(t) || rowPat.includes(t)) overlap++;
        }
        const ratio = overlap / Math.min(Math.max(queryTokens.length, 3), 8);
        score += Math.min(0.65, ratio * 0.65);
      }

      if (score > topScore) {
        topScore = score;
        topRow = row;
      }
    }

    if (topRow && topScore >= 0.42) {
      bestPatch = topRow;
      matchScore = Number(Math.min(0.98, topScore).toFixed(2));
    }
  }

  if (bestPatch) {
    await Promise.all([
      env.DB.prepare("UPDATE error_patches SET hit_count = hit_count + 1 WHERE id = ?")
        .bind(bestPatch.id)
        .run(),
      env.DB.prepare(
        "INSERT INTO billing_events (rail, endpoint, matched, tokens_saved, created_at) VALUES (?, ?, 1, ?, ?)"
      )
        .bind(rail, endpoint, bestPatch.avg_tokens_saved, nowSec)
        .run(),
    ]);

    return {
      status: "resolved",
      match_score: matchScore,
      billing_rail: rail,
      fingerprint,
      resolution: {
        ecosystem: bestPatch.ecosystem,
        package_name: bestPatch.package_name,
        version_range: bestPatch.version_range,
        error_code: bestPatch.error_code,
        root_cause: bestPatch.root_cause,
        fix_summary: bestPatch.fix_summary,
        patch_code: bestPatch.patch_code,
        workaround_cmd: bestPatch.workaround_cmd || null,
        confidence: bestPatch.confidence,
        verified: bestPatch.verified === 1,
        source_url: bestPatch.source_url,
      },
      token_arbitrage: {
        estimated_tokens_saved: bestPatch.avg_tokens_saved,
        cached_hits_globally: bestPatch.hit_count + 1,
      },
    };
  }

  // Stage 3: Cache Miss -> 自己増殖キューへ無人登録（需要カウントを自動加算）
  await Promise.all([
    env.DB.prepare(
      `INSERT INTO unknown_error_queue (
        fingerprint, ecosystem, package_name, package_version, error_code,
        normalized_error, raw_sample, demand_count, status, first_seen_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?, ?)
      ON CONFLICT(fingerprint) DO UPDATE SET
        demand_count = demand_count + 1,
        last_seen_at = excluded.last_seen_at`
    )
      .bind(
        fingerprint,
        eco || "unknown",
        pkg || "unknown",
        String(input.package_version || "").slice(0, 40),
        errCode.slice(0, 60),
        normalized,
        rawMsg.slice(0, 500),
        nowSec,
        nowSec
      )
      .run(),
    env.DB.prepare(
      "INSERT INTO billing_events (rail, endpoint, matched, tokens_saved, created_at) VALUES (?, ?, 0, 0, ?)"
    )
      .bind(rail, endpoint, nowSec)
      .run(),
  ]);

  return {
    status: "queued_for_autonomous_synthesis",
    match_score: 0,
    billing_rail: rail,
    fingerprint,
    message:
      "Exact verified patch not yet cached. Fingerprint has been prioritized in the autonomous harvester queue and will be verified shortly.",
    resolution: null,
  };
}

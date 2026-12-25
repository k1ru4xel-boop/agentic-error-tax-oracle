import { BillingRail, Env, ErrorPatchRow } from "./types";
import {
  buildFtsMatchQuery,
  computeErrorFingerprint,
  extractKeywords,
  generateSecureKey,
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
  callerHash: string;
  remainingFree?: number;
  apiKey?: string;
  bucketKey?: string;
  missBucketKey?: string;
  currentFreeCount?: number;
  freeQuota?: number;
  paymentError?: string;
}

const MONTH_SECONDS = 30 * 86400;

function getClientIp(request: Request): string {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "anon"
  );
}

function getBearerOrApiKey(request: Request): string {
  const direct = request.headers.get("X-API-Key");
  if (direct) return direct.trim();
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return new URL(request.url).searchParams.get("api_key")?.trim() || "";
}

async function verifyX402Payment(
  xPaymentHeader: string,
  env: Env,
  requestUrl: string
): Promise<{ valid: boolean; payer?: string; paymentHash?: string; reason?: string }> {
  if (!env.X402_PAY_TO_ADDRESS) {
    return { valid: false, reason: "x402 not configured on server" };
  }
  const paymentHash = await sha256Hex(xPaymentHeader);

  // Replay protection
  const existing = await env.DB.prepare("SELECT payment_hash FROM x402_receipts WHERE payment_hash = ?")
    .bind(paymentHash)
    .first<{ payment_hash: string }>();
  if (existing) {
    return { valid: false, reason: "Duplicate x402 payment header (replay rejected)" };
  }

  let decoded: Record<string, unknown> | null = null;
  try {
    decoded = JSON.parse(atob(xPaymentHeader)) as Record<string, unknown>;
  } catch {
    try {
      decoded = JSON.parse(xPaymentHeader) as Record<string, unknown>;
    } catch {
      return { valid: false, reason: "Malformed X-PAYMENT payload" };
    }
  }

  const priceUsd = Number(env.PRICE_PER_CALL_USD || "0.03");
  const atomicAmount = String(Math.max(1000, Math.round(priceUsd * 1_000_000)));
  const network = env.X402_NETWORK || "base";
  const facilitatorBase = (env.X402_FACILITATOR_URL || "https://x402.org/facilitator").replace(/\/$/, "");

  const paymentRequirements = {
    scheme: "exact",
    network,
    maxAmountRequired: atomicAmount,
    resource: requestUrl,
    description: "ErrorTax Oracle M2M resolution",
    mimeType: "application/json",
    payTo: env.X402_PAY_TO_ADDRESS,
    maxTimeoutSeconds: 60,
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base USDC default
  };

  try {
    const verifyRes = await fetch(`${facilitatorBase}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        x402Version: Number(decoded?.x402Version || 1),
        paymentHeader: xPaymentHeader,
        paymentRequirements,
      }),
    });

    if (!verifyRes.ok) {
      return { valid: false, reason: `x402 facilitator rejected (${verifyRes.status})` };
    }
    const verifyJson = (await verifyRes.json()) as { isValid?: boolean; invalidReason?: string; payer?: string };
    if (!verifyJson.isValid) {
      return { valid: false, reason: verifyJson.invalidReason || "x402 verification failed" };
    }

    // Settle on facilitator (best effort; fail closed if explicitly failed)
    const settleRes = await fetch(`${facilitatorBase}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        x402Version: Number(decoded?.x402Version || 1),
        paymentHeader: xPaymentHeader,
        paymentRequirements,
      }),
    });
    if (!settleRes.ok) {
      return { valid: false, reason: `x402 settle failed (${settleRes.status})` };
    }
    const settleJson = (await settleRes.json()) as { success?: boolean; payer?: string };
    if (settleJson.success === false) {
      return { valid: false, reason: "x402 settlement rejected" };
    }

    const payer = settleJson.payer || verifyJson.payer || String(decoded?.payer || "x402_payer");
    await env.DB.prepare(
      "INSERT INTO x402_receipts (payment_hash, payer, amount_atomic, network, verified_via, created_at) VALUES (?, ?, ?, ?, 'facilitator', ?)"
    )
      .bind(paymentHash, payer.slice(0, 120), atomicAmount, network, Math.floor(Date.now() / 1000))
      .run();

    return { valid: true, payer, paymentHash };
  } catch {
    return { valid: false, reason: "x402 facilitator unreachable" };
  }
}

/**
 * 4つの無人課金レール統合認証（No-Cure-No-Pay対応・月次リセット対応・x402実検証）
 */
export async function authenticateRequest(request: Request, env: Env): Promise<AuthResult> {
  const clientIp = getClientIp(request);
  const nowSec = Math.floor(Date.now() / 1000);

  // Rail 1: RapidAPI Marketplace Proxy Secret
  const rapidSecret = request.headers.get("X-RapidAPI-Proxy-Secret");
  if (rapidSecret && env.RAPIDAPI_PROXY_SECRET && timingSafeEqual(rapidSecret, env.RAPIDAPI_PROXY_SECRET)) {
    const rapidUser = request.headers.get("X-RapidAPI-User") || clientIp;
    const callerHash = (await sha256Hex(`rapid:${rapidUser}`)).slice(0, 16);
    return { allowed: true, rail: "rapidapi", callerHash };
  }

  // Rail 2: Apify Store Actor Wrapper Secret
  const apifySecret = request.headers.get("X-Apify-Secret");
  if (apifySecret && env.APIFY_PROXY_SECRET && timingSafeEqual(apifySecret, env.APIFY_PROXY_SECRET)) {
    const runId = request.headers.get("X-Apify-Run-Id") || clientIp;
    const callerHash = (await sha256Hex(`apify:${runId}`)).slice(0, 16);
    return { allowed: true, rail: "apify", callerHash };
  }

  // Rail 3: Direct Paid API Key (Stripe Webhook自動発行 + 月次自動リセット)
  const apiKey = getBearerOrApiKey(request);
  if (apiKey) {
    const keyRow = await env.DB.prepare(
      "SELECT monthly_limit, usage_count, period_start, active FROM api_keys WHERE api_key = ?"
    )
      .bind(apiKey)
      .first<{ monthly_limit: number; usage_count: number; period_start: number; active: number }>();

    if (!keyRow || keyRow.active !== 1) {
      return { allowed: false, rail: "blocked_402", callerHash: "invalid_key", remainingFree: 0 };
    }

    let effectiveUsage = keyRow.usage_count;
    if (!keyRow.period_start || nowSec - keyRow.period_start >= MONTH_SECONDS) {
      await env.DB.prepare("UPDATE api_keys SET usage_count = 0, period_start = ? WHERE api_key = ?")
        .bind(nowSec, apiKey)
        .run();
      effectiveUsage = 0;
    }

    if (effectiveUsage < keyRow.monthly_limit) {
      const callerHash = (await sha256Hex(`key:${apiKey}`)).slice(0, 16);
      return { allowed: true, rail: "stripe_key", callerHash, apiKey };
    }
    return { allowed: false, rail: "blocked_402", callerHash: "quota_exceeded", remainingFree: 0 };
  }

  // Rail 4: x402 Autonomic Machine Micropayment (X-PAYMENT header)
  const xPayment = request.headers.get("X-PAYMENT");
  if (xPayment) {
    const check = await verifyX402Payment(xPayment, env, request.url);
    if (check.valid) {
      const callerHash = (await sha256Hex(`x402:${check.payer || check.paymentHash}`)).slice(0, 16);
      return { allowed: true, rail: "x402", callerHash };
    }
    return {
      allowed: false,
      rail: "blocked_402",
      callerHash: "x402_invalid",
      remainingFree: 0,
      paymentError: check.reason,
    };
  }

  // Rail 5: Free Daily Sandbox Quota
  const freeQuota = Math.max(0, Number(env.FREE_DAILY_QUOTA || "5"));
  if (freeQuota === 0) {
    return { allowed: false, rail: "blocked_402", callerHash: "free_disabled", remainingFree: 0 };
  }

  const ua = (request.headers.get("User-Agent") || "").slice(0, 64);
  const today = new Date().toISOString().slice(0, 10);
  const ipHash = (await sha256Hex(`${clientIp}|${today}`)).slice(0, 20);
  const callerHash = (await sha256Hex(`free:${clientIp}:${ua}`)).slice(0, 16);
  const bucketKey = `${ipHash}:${today}`;
  const missBucketKey = `miss:${ipHash}:${today}`;

  const [hitRow, missRow] = await Promise.all([
    env.DB.prepare("SELECT req_count FROM free_quota_usage WHERE bucket_key = ?")
      .bind(bucketKey)
      .first<{ req_count: number }>(),
    env.DB.prepare("SELECT req_count FROM free_quota_usage WHERE bucket_key = ?")
      .bind(missBucketKey)
      .first<{ req_count: number }>(),
  ]);

  const current = Number(hitRow?.req_count || 0);
  const currentMiss = Number(missRow?.req_count || 0);
  if (current >= freeQuota || currentMiss >= freeQuota * 4) {
    return { allowed: false, rail: "blocked_402", callerHash, remainingFree: 0 };
  }

  return {
    allowed: true,
    rail: "free",
    callerHash,
    bucketKey,
    missBucketKey,
    currentFreeCount: current,
    freeQuota,
    remainingFree: Math.max(0, freeQuota - current),
  };
}

/**
 * 解決成功時（または実行ツール成功時）のみクォータ/使用回数を消費する（No-Cure-No-Pay）
 */
export function buildQuotaChargeStatement(env: Env, auth: AuthResult, isHit: boolean): D1PreparedStatement | null {
  const nowSec = Math.floor(Date.now() / 1000);
  if (auth.rail === "stripe_key" && auth.apiKey && isHit) {
    return env.DB.prepare("UPDATE api_keys SET usage_count = usage_count + 1 WHERE api_key = ?").bind(auth.apiKey);
  }
  if (auth.rail === "free") {
    const key = isHit ? auth.bucketKey : auth.missBucketKey;
    if (!key) return null;
    return env.DB.prepare(
      `INSERT INTO free_quota_usage (bucket_key, req_count, updated_at) VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET req_count = req_count + 1, updated_at = excluded.updated_at`
    ).bind(key, nowSec);
  }
  return null;
}

export function buildPaymentRequiredResponse(env: Env, paymentError?: string): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const priceUsd = env.PRICE_PER_CALL_USD || "0.03";
  const atomicAmount = String(Math.max(1000, Math.round(Number(priceUsd) * 1_000_000)));

  return jsonResponse(
    {
      error: "Payment Required",
      code: "ERR_QUOTA_EXCEEDED_402",
      ...(paymentError ? { payment_error: paymentError } : {}),
      economics: {
        price_per_resolution_usd: Number(priceUsd),
        billing_policy: "No-Cure-No-Pay: Quota and credits are charged ONLY when a verified match or tool result is returned.",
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
              maxAmountRequired: atomicAmount,
              payTo: env.X402_PAY_TO_ADDRESS,
              asset: "USDC",
              facilitator: env.X402_FACILITATOR_URL || "https://x402.org/facilitator",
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

async function getEdgeCachedPatch(fingerprint: string): Promise<ErrorPatchRow | null> {
  try {
    const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    if (!cache) return null;
    const hit = await cache.match(new Request(`https://cache.internal/patch/${encodeURIComponent(fingerprint)}`));
    if (!hit) return null;
    return (await hit.json()) as ErrorPatchRow;
  } catch {
    return null;
  }
}

async function setEdgeCachedPatch(fingerprint: string, row: ErrorPatchRow): Promise<void> {
  try {
    const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    if (!cache) return;
    const resp = new Response(JSON.stringify(row), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
    });
    await cache.put(new Request(`https://cache.internal/patch/${encodeURIComponent(fingerprint)}`), resp);
  } catch {
    // Ignore cache write errors in non-edge runtimes
  }
}

export async function invalidateEdgeCachedPatch(fingerprint: string): Promise<void> {
  try {
    const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    if (!cache) return;
    await cache.delete(new Request(`https://cache.internal/patch/${encodeURIComponent(fingerprint)}`));
  } catch {}
}

/**
 * コア解決ロジック：
 * 1) Edge Cache + 完全フィンガープリント一致
 * 2) SQLite FTS5 (BM25) + パッケージ/エラーコード/ライフサイクル重み付けスコアリング
 * 3) 未一致時は自己増殖キュー（unknown_error_queue）へ無償登録
 */
export async function resolveErrorCore(
  env: Env,
  input: ResolveInput,
  auth: AuthResult,
  endpoint: string,
  ctx?: ExecutionContext
) {
  const startMs = Date.now();
  const nowSec = Math.floor(startMs / 1000);
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const eco = (input.ecosystem || "").trim().toLowerCase();
  const pkg = (input.package_name || "").trim().toLowerCase();
  const errCode = (input.error_code || "").trim().toUpperCase();
  const rawMsg = String(input.error_message || "").trim();

  const { fingerprint, normalized } = await computeErrorFingerprint(eco, pkg, errCode, rawMsg);

  // Implicit negative feedback check: same caller retrying exact same fingerprint within 10 minutes
  try {
    const recent = await env.DB.prepare(
      `SELECT resolution_id, fingerprint FROM resolution_feedback
       WHERE fingerprint = ? AND caller_hash = ? AND outcome = 'pending' AND created_at > ?
       ORDER BY created_at DESC LIMIT 1`
    )
      .bind(fingerprint, auth.callerHash, nowSec - 600)
      .first<{ resolution_id: string; fingerprint: string }>();
    if (recent) {
      await env.DB.batch([
        env.DB.prepare("UPDATE resolution_feedback SET outcome = 'failed' WHERE resolution_id = ?").bind(
          recent.resolution_id
        ),
        env.DB.prepare(
          "UPDATE error_patches SET feedback_neg = feedback_neg + 1 WHERE fingerprint = ?"
        ).bind(recent.fingerprint),
      ]);
    }
  } catch {
    // Non-fatal if feedback check fails
  }

  // Stage 1: Edge Cache -> Exact fingerprint hit
  let bestPatch: ErrorPatchRow | null = await getEdgeCachedPatch(fingerprint);
  let fromEdgeCache = Boolean(bestPatch);
  if (!bestPatch) {
    bestPatch = await env.DB.prepare(
      "SELECT * FROM error_patches WHERE fingerprint = ? AND verified = 1 LIMIT 1"
    )
      .bind(fingerprint)
      .first<ErrorPatchRow>();
    if (bestPatch) {
      const writeCache = setEdgeCachedPatch(fingerprint, bestPatch);
      if (ctx) ctx.waitUntil(writeCache);
      else await writeCache;
    }
  }
  let matchScore = bestPatch ? 1.0 : 0;

  // Stage 2: FTS5 BM25 Search + Fallback Candidate Pool Scoring
  if (!bestPatch) {
    const pkgStop = new Set(pkg.split(/[\s/:._-]+/).filter((t) => t.length >= 2));
    const msgTokens = extractKeywords(`${errCode} ${rawMsg}`).filter((t) => !pkgStop.has(t));
    const ftsTokens = Array.from(new Set([...msgTokens, ...pkgStop])).slice(0, 14);
    const ftsQuery = buildFtsMatchQuery(ftsTokens);
    const candidateMap = new Map<number, ErrorPatchRow>();

    if (ftsQuery) {
      try {
        const ftsRows = await env.DB.prepare(
          `SELECT p.* FROM error_patches_fts f
           JOIN error_patches p ON p.id = f.rowid
           WHERE error_patches_fts MATCH ? AND p.verified = 1
           ORDER BY bm25(error_patches_fts) ASC, p.hit_count DESC
           LIMIT 40`
        )
          .bind(ftsQuery)
          .all<ErrorPatchRow>();
        for (const r of ftsRows.results || []) candidateMap.set(r.id, r);
      } catch {
        // Fallback smoothly if FTS query syntax cannot evaluate
      }
    }

    if (candidateMap.size < 10) {
      const fallbackRows = await env.DB.prepare(
        `SELECT * FROM error_patches WHERE verified = 1
         ORDER BY (CASE WHEN lower(package_name) = ? THEN 2 WHEN lower(ecosystem) = ? THEN 1 ELSE 0 END) DESC,
                  hit_count DESC
         LIMIT 40`
      )
        .bind(pkg || "__none__", eco || "__none__")
        .all<ErrorPatchRow>();
      for (const r of fallbackRows.results || []) {
        if (!candidateMap.has(r.id)) candidateMap.set(r.id, r);
      }
    }

    let topScore = 0;
    let topRow: ErrorPatchRow | null = null;

    for (const row of candidateMap.values()) {
      let score = 0;
      let msgSignal = 0;
      const rowPkg = row.package_name.toLowerCase();
      const rowCode = row.error_code.toUpperCase();
      const rowKwSet = new Set(row.keywords.toLowerCase().split(/\s+/).filter(Boolean));
      const rowPat = row.error_pattern.toLowerCase();

      if (pkg && (rowPkg === pkg || rowPkg.includes(pkg) || pkg.includes(rowPkg))) score += 0.25;
      if (errCode && rowCode && rowCode === errCode) {
        score += 0.45;
        msgSignal++;
      }
      if (normalized && rowPat.length >= 6) {
        const sliceLen = Math.min(36, normalized.length, rowPat.length);
        if (
          sliceLen >= 6 &&
          (normalized.includes(rowPat.slice(0, sliceLen)) || rowPat.includes(normalized.slice(0, sliceLen)))
        ) {
          score += 0.45;
          msgSignal++;
        }
      }

      if (msgTokens.length > 0 && rowKwSet.size > 0) {
        let overlap = 0;
        for (const t of msgTokens) {
          if (rowKwSet.has(t) || rowPat.includes(t)) overlap++;
        }
        if (overlap > 0) msgSignal++;
        const ratio = overlap / Math.min(Math.max(msgTokens.length, 3), 8);
        score += Math.min(0.65, ratio * 0.65);
      }

      // 必須：パッケージ名一致だけでなく、エラー内容のシグナルが1つ以上一致すること
      if (msgSignal === 0) continue;

      // Evolutionary lifecycle & quality adjustment
      if (row.lifecycle === "promoted") score += 0.05;
      if (row.feedback_neg > row.feedback_pos + 3) score -= 0.15;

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

  const latencyMs = Math.max(1, Date.now() - startMs);

  if (bestPatch) {
    const resolutionId = generateSecureKey("res_").slice(0, 22);
    const statements: D1PreparedStatement[] = [
      env.DB.prepare("UPDATE error_patches SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?").bind(
        nowSec,
        bestPatch.id
      ),
      env.DB.prepare(
        "INSERT INTO billing_events (rail, endpoint, caller_hash, fingerprint, matched, tokens_saved, latency_ms, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)"
      ).bind(
        auth.rail,
        endpoint,
        auth.callerHash,
        bestPatch.fingerprint,
        bestPatch.avg_tokens_saved,
        latencyMs,
        nowSec
      ),
      env.DB.prepare(
        "INSERT INTO resolution_feedback (resolution_id, fingerprint, caller_hash, outcome, created_at) VALUES (?, ?, ?, 'pending', ?)"
      ).bind(resolutionId, bestPatch.fingerprint, auth.callerHash, nowSec),
    ];

    const chargeStmt = buildQuotaChargeStatement(env, auth, true);
    if (chargeStmt) statements.push(chargeStmt);

    await env.DB.batch(statements);

    const slugOrFp = bestPatch.slug || bestPatch.fingerprint;
    const seoUrl = baseUrl ? `${baseUrl}/fixes/${encodeURIComponent(bestPatch.ecosystem)}/${encodeURIComponent(slugOrFp)}` : "";

    return {
      status: "resolved",
      resolution_id: resolutionId,
      match_score: matchScore,
      cache_hit: fromEdgeCache ? "edge" : "d1",
      lifecycle: bestPatch.lifecycle || "seed",
      billing_rail: auth.rail,
      fingerprint: bestPatch.fingerprint,
      seo_url: seoUrl,
      feedback_endpoint: baseUrl ? `${baseUrl}/v1/feedback` : "/v1/feedback",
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

  // Stage 3: Cache Miss -> 無償で自己増殖キューへ登録（No-Cure-No-Pay: 本課金枠は消費しない）
  const missStatements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO unknown_error_queue (
        fingerprint, ecosystem, package_name, package_version, error_code,
        normalized_error, raw_sample, demand_count, unique_callers, attempt_count, next_retry_at, status, first_seen_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 0, 0, 'pending', ?, ?)
      ON CONFLICT(fingerprint) DO UPDATE SET
        demand_count = demand_count + 1,
        unique_callers = unique_callers + (CASE WHEN last_seen_at < ? THEN 1 ELSE 0 END),
        last_seen_at = excluded.last_seen_at`
    ).bind(
      fingerprint,
      eco || "unknown",
      pkg || "unknown",
      String(input.package_version || "").slice(0, 40),
      errCode.slice(0, 60),
      normalized || rawMsg.slice(0, 300),
      rawMsg.slice(0, 500),
      nowSec,
      nowSec,
      nowSec - 300
    ),
    env.DB.prepare(
      "INSERT INTO billing_events (rail, endpoint, caller_hash, fingerprint, matched, tokens_saved, latency_ms, created_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?)"
    ).bind(auth.rail, endpoint, auth.callerHash, fingerprint, latencyMs, nowSec),
  ];

  const missQuotaStmt = buildQuotaChargeStatement(env, auth, false);
  if (missQuotaStmt) missStatements.push(missQuotaStmt);

  await env.DB.batch(missStatements);

  return {
    status: "queued_for_autonomous_synthesis",
    match_score: 0,
    quota_charged: false,
    billing_rail: auth.rail,
    fingerprint,
    message:
      "No verified patch matched yet. Your quota was NOT charged (No-Cure-No-Pay), and this fingerprint has been prioritized in the autonomous synthesis queue.",
    resolution: null,
  };
}

export async function recordExplicitFeedback(
  env: Env,
  resolutionId: string,
  helpful: boolean
): Promise<{ ok: boolean; updated: boolean }> {
  const row = await env.DB.prepare(
    "SELECT resolution_id, fingerprint, outcome FROM resolution_feedback WHERE resolution_id = ? LIMIT 1"
  )
    .bind(resolutionId)
    .first<{ resolution_id: string; fingerprint: string; outcome: string }>();

  if (!row || row.outcome !== "pending") {
    return { ok: true, updated: false };
  }

  const nextOutcome = helpful ? "helpful" : "failed";
  const col = helpful ? "feedback_pos" : "feedback_neg";
  await env.DB.batch([
    env.DB.prepare("UPDATE resolution_feedback SET outcome = ? WHERE resolution_id = ?").bind(
      nextOutcome,
      resolutionId
    ),
    env.DB.prepare(`UPDATE error_patches SET ${col} = ${col} + 1 WHERE fingerprint = ?`).bind(row.fingerprint),
  ]);

  await invalidateEdgeCachedPatch(row.fingerprint);
  return { ok: true, updated: true };
}

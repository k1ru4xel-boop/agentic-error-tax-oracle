import { BillingRail, CtaVariant, Env, ErrorPatchRow } from "./types";
import {
  buildFtsMatchQuery,
  computeErrorFingerprint,
  decodeBase64Utf8,
  encodeBase64Json,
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

export interface X402PendingSettlement {
  xPaymentHeader: string;
  decoded: Record<string, unknown>;
  x402Version: number;
  paymentRequirementsV1: Record<string, unknown>;
  paymentRequirementsV2: Record<string, unknown>;
  paymentHash: string;
  payer: string;
  atomicAmount: string;
  caip2Network: string;
  v1Network: string;
}

export interface AuthResult {
  allowed: boolean;
  rail: BillingRail;
  callerHash: string;
  remainingFree?: number;
  ctaVariant?: CtaVariant;
  apiKey?: string;
  bucketKey?: string;
  missBucketKey?: string;
  currentFreeCount?: number;
  freeQuota?: number;
  paymentError?: string;
  x402Pending?: X402PendingSettlement;
}

const MONTH_SECONDS = 30 * 86400;
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

export function resolveX402NetworkMeta(networkRaw?: string) {
  const n = (networkRaw || "base").trim().toLowerCase();
  if (n === "base-sepolia" || n === "eip155:84532") {
    return {
      v1Network: "base-sepolia",
      caip2: "eip155:84532",
      asset: BASE_SEPOLIA_USDC,
      extra: { name: "USDC", version: "2" },
    };
  }
  if (n.includes(":")) {
    return {
      v1Network: n === "eip155:8453" ? "base" : n,
      caip2: n,
      asset: BASE_USDC,
      extra: { name: "USD Coin", version: "2" },
    };
  }
  return {
    v1Network: n,
    caip2: n === "base" ? "eip155:8453" : n,
    asset: BASE_USDC,
    extra: { name: "USD Coin", version: "2" },
  };
}

export function buildX402Requirements(env: Env, requestUrl: string) {
  const baseUrl = (env.PUBLIC_BASE_URL || "https://example.workers.dev").replace(/\/$/, "");
  const cleanUrl = requestUrl && /^https?:\/\//i.test(requestUrl) ? requestUrl : `${baseUrl}/v1/resolve`;
  const priceUsd = env.PRICE_PER_CALL_USD || "0.03";
  const atomicAmount = String(Math.max(1000, Math.round(Number(priceUsd) * 1_000_000)));
  const net = resolveX402NetworkMeta(env.X402_NETWORK);
  const payTo = (env.X402_PAY_TO_ADDRESS || "").trim();

  const v1Req = {
    scheme: "exact",
    network: net.v1Network,
    maxAmountRequired: atomicAmount,
    resource: cleanUrl,
    description: `ErrorTax Oracle resolution/tool ($${priceUsd} USDC)`,
    mimeType: "application/json",
    payTo,
    maxTimeoutSeconds: 60,
    asset: net.asset,
    extra: net.extra,
  };

  const v2Req = {
    scheme: "exact",
    network: net.caip2,
    amount: atomicAmount,
    asset: net.asset,
    payTo,
    maxTimeoutSeconds: 60,
    extra: net.extra,
  };

  const v2HeaderObj = {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header is required",
    resource: {
      url: cleanUrl,
      description: `ErrorTax Oracle M2M resolution or deterministic JP tool ($${priceUsd} USDC)`,
      mimeType: "application/json",
    },
    accepts: [v2Req],
  };

  return { atomicAmount, net, cleanUrl, payTo, priceUsd, v1Req, v2Req, v2HeaderObj };
}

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
): Promise<{ valid: boolean; pending?: X402PendingSettlement; reason?: string }> {
  if (!env.X402_PAY_TO_ADDRESS) {
    return { valid: false, reason: "x402 not configured on server" };
  }
  if (xPaymentHeader.length > 131072) {
    return { valid: false, reason: "x402 header exceeds max length" };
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
    decoded = JSON.parse(decodeBase64Utf8(xPaymentHeader)) as Record<string, unknown>;
  } catch {
    try {
      decoded = JSON.parse(xPaymentHeader) as Record<string, unknown>;
    } catch {
      return { valid: false, reason: "Malformed x402 payment payload" };
    }
  }

  if (!decoded || typeof decoded !== "object") {
    return { valid: false, reason: "Invalid x402 JSON object" };
  }

  const { atomicAmount, net, payTo, v1Req, v2Req } = buildX402Requirements(env, requestUrl);
  const clientVersion = Number(decoded.x402Version || 1);

  // Client-declared accepted terms must match server terms if provided (anti-tampering)
  const accepted = decoded.accepted as Record<string, unknown> | undefined;
  if (accepted && typeof accepted === "object") {
    if (accepted.payTo && String(accepted.payTo).toLowerCase() !== payTo.toLowerCase()) {
      return { valid: false, reason: "x402 payTo recipient mismatch" };
    }
    const clientAmount = Number(accepted.amount ?? accepted.maxAmountRequired ?? 0);
    if (clientAmount > 0 && clientAmount < Number(atomicAmount)) {
      return { valid: false, reason: "x402 payment amount below required price" };
    }
  }

  const facilitatorBase = (env.X402_FACILITATOR_URL || "https://x402.org/facilitator").replace(/\/$/, "");
  const activeReq = clientVersion === 2 ? v2Req : v1Req;

  try {
    const verifyRes = await fetch(`${facilitatorBase}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        x402Version: clientVersion,
        paymentHeader: xPaymentHeader,
        paymentPayload: decoded,
        paymentRequirements: activeReq,
      }),
    });

    if (!verifyRes.ok) {
      return { valid: false, reason: `x402 facilitator rejected (${verifyRes.status})` };
    }
    const verifyJson = (await verifyRes.json()) as { isValid?: boolean; invalidReason?: string; payer?: string };
    if (!verifyJson.isValid) {
      return { valid: false, reason: verifyJson.invalidReason || "x402 verification failed" };
    }

    const payer = verifyJson.payer || String(decoded?.payer || "x402_payer");
    return {
      valid: true,
      pending: {
        xPaymentHeader,
        decoded,
        x402Version: clientVersion,
        paymentRequirementsV1: v1Req,
        paymentRequirementsV2: v2Req,
        paymentHash,
        payer,
        atomicAmount,
        caip2Network: net.caip2,
        v1Network: net.v1Network,
      },
    };
  } catch {
    return { valid: false, reason: "x402 facilitator unreachable" };
  }
}

/**
 * Deferred settlement honoring No-Cure-No-Pay: settles ONLY after a cure or tool execution succeeds.
 */
export async function settleX402Payment(
  env: Env,
  pending?: X402PendingSettlement
): Promise<{ settled: boolean; headers: Record<string, string>; receipt?: Record<string, unknown>; reason?: string }> {
  if (!pending) return { settled: true, headers: {} };

  const facilitatorBase = (env.X402_FACILITATOR_URL || "https://x402.org/facilitator").replace(/\/$/, "");
  const activeReq = pending.x402Version === 2 ? pending.paymentRequirementsV2 : pending.paymentRequirementsV1;

  try {
    const settleRes = await fetch(`${facilitatorBase}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        x402Version: pending.x402Version,
        paymentHeader: pending.xPaymentHeader,
        paymentPayload: pending.decoded,
        paymentRequirements: activeReq,
      }),
    });
    if (!settleRes.ok) {
      return { settled: false, headers: {}, reason: `x402 settle failed (${settleRes.status})` };
    }
    const settleJson = (await settleRes.json()) as {
      success?: boolean;
      errorReason?: string;
      payer?: string;
      transaction?: string;
    };
    if (settleJson.success === false) {
      return { settled: false, headers: {}, reason: settleJson.errorReason || "x402 settlement rejected" };
    }

    const payer = settleJson.payer || pending.payer || "x402_payer";
    const txHash = String(settleJson.transaction || "");
    await env.DB.prepare(
      "INSERT OR IGNORE INTO x402_receipts (payment_hash, payer, amount_atomic, network, verified_via, tx_hash, created_at) VALUES (?, ?, ?, ?, 'facilitator', ?, ?)"
    )
      .bind(
        pending.paymentHash,
        payer.slice(0, 120),
        pending.atomicAmount,
        pending.caip2Network,
        txHash.slice(0, 120),
        Math.floor(Date.now() / 1000)
      )
      .run();

    const receipt = {
      success: true,
      transaction: txHash,
      network: pending.caip2Network,
      payer,
      amount: pending.atomicAmount,
    };
    const encodedReceipt = encodeBase64Json(receipt);
    return {
      settled: true,
      receipt,
      headers: {
        "PAYMENT-RESPONSE": encodedReceipt,
        "X-PAYMENT-RESPONSE": encodedReceipt,
      },
    };
  } catch {
    return { settled: false, headers: {}, reason: "x402 settle network error" };
  }
}

/**
 * 5つの無人課金レール統合認証（RapidAPI / Apify / Stripe Key & Credits / x402 v1+v2 / Free IP Quota）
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

  // Rail 3: Direct Paid API Key (Stripe Monthly Subscription Auto-Reset + One-Time Credits Pack)
  const apiKey = getBearerOrApiKey(request);
  if (apiKey) {
    const keyRow = await env.DB.prepare(
      "SELECT plan, monthly_limit, usage_count, period_start, active FROM api_keys WHERE api_key = ?"
    )
      .bind(apiKey)
      .first<{ plan: string; monthly_limit: number; usage_count: number; period_start: number; active: number }>();

    if (!keyRow || keyRow.active !== 1) {
      return { allowed: false, rail: "blocked_402", callerHash: "invalid_key", remainingFree: 0 };
    }

    let effectiveUsage = keyRow.usage_count;
    // クレジットパック ('credits') は使い切り型のため30日自動リセットしない
    if (keyRow.plan !== "credits" && (!keyRow.period_start || nowSec - keyRow.period_start >= MONTH_SECONDS)) {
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

  // Rail 4: x402 Autonomic Machine Micropayment (V2 PAYMENT-SIGNATURE + V1 X-PAYMENT)
  const xPayment = request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("X-PAYMENT");
  if (xPayment) {
    const check = await verifyX402Payment(xPayment, env, request.url);
    if (check.valid && check.pending) {
      const callerHash = (await sha256Hex(`x402:${check.pending.payer || check.pending.paymentHash}`)).slice(0, 16);
      return { allowed: true, rail: "x402", callerHash, x402Pending: check.pending };
    }
    return {
      allowed: false,
      rail: "blocked_402",
      callerHash: "x402_invalid",
      remainingFree: 0,
      paymentError: check.reason,
    };
  }

  // Rail 5: Free Daily Sandbox Quota (with bounded runtime_config + A/B CTA experiment)
  const envQuota = Math.max(0, Number(env.FREE_DAILY_QUOTA ?? "5"));
  if (envQuota === 0) {
    return {
      allowed: false,
      rail: "blocked_402",
      callerHash: "free_disabled",
      remainingFree: 0,
      ctaVariant: "roi_first",
    };
  }

  const ua = (request.headers.get("User-Agent") || "").slice(0, 64);
  const today = new Date().toISOString().slice(0, 10);
  const ipHash = (await sha256Hex(`${clientIp}|${today}`)).slice(0, 20);
  const callerHash = (await sha256Hex(`free:${clientIp}:${ua}`)).slice(0, 16);
  const bucketKey = `${ipHash}:${today}`;
  const missBucketKey = `miss:${ipHash}:${today}`;

  const [hitRow, missRow, cfgRes] = await Promise.all([
    env.DB.prepare("SELECT req_count FROM free_quota_usage WHERE bucket_key = ?")
      .bind(bucketKey)
      .first<{ req_count: number }>(),
    env.DB.prepare("SELECT req_count FROM free_quota_usage WHERE bucket_key = ?")
      .bind(missBucketKey)
      .first<{ req_count: number }>(),
    env.DB.prepare("SELECT key, value FROM runtime_config WHERE key IN ('free_daily_quota', 'cta_variant')")
      .all<{ key: string; value: string }>()
      .catch(() => ({ results: [] as Array<{ key: string; value: string }> })),
  ]);

  const cfgMap = new Map<string, string>((cfgRes.results || []).map((r) => [r.key, r.value]));
  const tunedQuota = Number(cfgMap.get("free_daily_quota"));
  const freeQuota =
    Number.isFinite(tunedQuota) && tunedQuota >= 1 && tunedQuota <= 20 ? Math.round(tunedQuota) : envQuota;
  const ctaVariant = pickStickyVariant(callerHash, cfgMap.get("cta_variant"));

  const current = Number(hitRow?.req_count || 0);
  const currentMiss = Number(missRow?.req_count || 0);
  if (current >= freeQuota || currentMiss >= freeQuota * 4) {
    return { allowed: false, rail: "blocked_402", callerHash, remainingFree: 0, ctaVariant };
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
    ctaVariant,
  };
}

export const CTA_VARIANTS: readonly CtaVariant[] = ["roi_first", "credits_first", "pay_as_you_go"] as const;

export function pickStickyVariant(seed: string, configured?: string): CtaVariant {
  if (configured === "roi_first" || configured === "credits_first" || configured === "pay_as_you_go") {
    return configured;
  }
  let acc = 0;
  for (let i = 0; i < seed.length; i++) acc = (acc + seed.charCodeAt(i)) % 997;
  return CTA_VARIANTS[acc % CTA_VARIANTS.length];
}

export async function readRuntimeConfig(env: Env): Promise<{
  freeDailyQuota: number;
  ctaVariantSetting: string;
  entries: Array<{ key: string; value: string; updated_by: string; reason: string; updated_at: number }>;
}> {
  const envQuota = Math.max(0, Number(env.FREE_DAILY_QUOTA ?? "5"));
  try {
    const res = await env.DB.prepare(
      "SELECT key, value, updated_by, reason, updated_at FROM runtime_config ORDER BY updated_at DESC"
    ).all<{ key: string; value: string; updated_by: string; reason: string; updated_at: number }>();
    const rows = res.results || [];
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const qRaw = Number(map.get("free_daily_quota"));
    const freeDailyQuota =
      envQuota === 0
        ? 0
        : Number.isFinite(qRaw) && qRaw >= 1 && qRaw <= 20
          ? Math.round(qRaw)
          : envQuota;
    return {
      freeDailyQuota,
      ctaVariantSetting: map.get("cta_variant") || "auto",
      entries: rows,
    };
  } catch {
    return {
      freeDailyQuota: envQuota,
      ctaVariantSetting: "auto",
      entries: [],
    };
  }
}

export async function safeInsertBillingEvent(
  env: Env,
  ev: {
    rail: BillingRail;
    endpoint: string;
    callerHash: string;
    fingerprint?: string;
    matched?: number;
    tokensSaved?: number;
    latencyMs?: number;
    meta?: Record<string, unknown>;
    createdAt?: number;
  }
): Promise<void> {
  const nowSec = ev.createdAt || Math.floor(Date.now() / 1000);
  const metaJson = ev.meta ? JSON.stringify(ev.meta).slice(0, 500) : "";
  try {
    await env.DB.prepare(
      "INSERT INTO billing_events (rail, endpoint, caller_hash, fingerprint, matched, tokens_saved, latency_ms, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        ev.rail,
        ev.endpoint,
        ev.callerHash,
        ev.fingerprint || "",
        ev.matched ?? 0,
        ev.tokensSaved ?? 0,
        ev.latencyMs ?? 0,
        metaJson,
        nowSec
      )
      .run();
  } catch {
    // Fallback cleanly if legacy table schema lacks meta column
    await env.DB.prepare(
      "INSERT INTO billing_events (rail, endpoint, caller_hash, fingerprint, matched, tokens_saved, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        ev.rail,
        ev.endpoint,
        ev.callerHash,
        ev.fingerprint || "",
        ev.matched ?? 0,
        ev.tokensSaved ?? 0,
        ev.latencyMs ?? 0,
        nowSec
      )
      .run();
  }
}

function buildTrackedStripeUrls(env: Env, source: string, variant: CtaVariant): { proUrl: string; creditsUrl: string } {
  const baseUrl = (env.PUBLIC_BASE_URL || "https://example.workers.dev").replace(/\/$/, "");
  const hasStripeDynamic = Boolean(env.STRIPE_SECRET_KEY);
  const qs = `&source=${encodeURIComponent(source)}&variant=${encodeURIComponent(variant)}`;
  const proUrl = env.STRIPE_PAYMENT_LINK || (hasStripeDynamic ? `${baseUrl}/v1/checkout/start?plan=pro${qs}` : `${baseUrl}/#connect`);
  const creditsUrl =
    env.STRIPE_CREDITS_PAYMENT_LINK ||
    (hasStripeDynamic ? `${baseUrl}/v1/checkout/start?plan=credits${qs}` : `${baseUrl}/#connect`);
  return { proUrl, creditsUrl };
}

export function buildQuotaNotice(
  env: Env,
  auth: AuthResult,
  isCharged: boolean
): Record<string, unknown> | undefined {
  if (auth.rail !== "free" || auth.remainingFree === undefined) return undefined;
  const remainingAfter = Math.max(0, auth.remainingFree - (isCharged ? 1 : 0));
  if (remainingAfter > 2) return undefined;

  const variant: CtaVariant = auth.ctaVariant || "roi_first";
  const { proUrl, creditsUrl } = buildTrackedStripeUrls(env, "quota_low", variant);
  const creditsCalls = Number(env.STRIPE_CREDITS_CALLS || "500");
  const creditsPrice = Number(env.STRIPE_CREDITS_PRICE_USD || "9");
  const x402Configured = Boolean((env.X402_PAY_TO_ADDRESS || "").trim());

  return {
    free_remaining_today: remainingAfter,
    variant,
    message:
      remainingAfter === 0
        ? `Daily free sandbox quota exhausted. Upgrade via $${creditsPrice} Prepaid Credits (${creditsCalls} cures) or Pro to keep agents running.`
        : `Only ${remainingAfter} free sandbox cure(s) left today. Switch to $${creditsPrice} Prepaid Credits (${creditsCalls} cures, no expiry)${x402Configured ? " or x402 USDC" : ""} to prevent interruption.`,
    recommended_checkout_url: variant === "pay_as_you_go" && env.APIFY_ACTOR_URL ? env.APIFY_ACTOR_URL : creditsUrl,
    credits_checkout_url: creditsUrl,
    pro_checkout_url: proUrl,
    apify_actor_url: env.APIFY_ACTOR_URL || null,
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

export function buildPaymentRequiredResponse(
  env: Env,
  paymentError?: string,
  requestUrl?: string,
  opts?: { ctaVariant?: CtaVariant }
): Response {
  const baseUrl = (env.PUBLIC_BASE_URL || "https://example.workers.dev").replace(/\/$/, "");
  const x402Meta = buildX402Requirements(env, requestUrl || `${baseUrl}/v1/resolve`);
  const variant: CtaVariant = opts?.ctaVariant || "roi_first";
  const { proUrl: stripeProUrl, creditsUrl: stripeCreditsUrl } = buildTrackedStripeUrls(env, "402", variant);
  const creditsCalls = Number(env.STRIPE_CREDITS_CALLS || "500");
  const creditsPrice = Number(env.STRIPE_CREDITS_PRICE_USD || "9");

  const ctaCopy: Record<CtaVariant, { headline: string; primary_rail: string; primary_url: string | null }> = {
    roi_first: {
      headline: `Save ~5x in LLM tokens: $${x402Meta.priceUsd}/cure beats $0.15-$0.50 in failed agent retry loops.`,
      primary_rail: "stripe_credits",
      primary_url: stripeCreditsUrl,
    },
    credits_first: {
      headline: `Unlock ${creditsCalls} deterministic fixes instantly for $${creditsPrice} one-time (no subscription, never expires).`,
      primary_rail: "stripe_credits",
      primary_url: stripeCreditsUrl,
    },
    pay_as_you_go: {
      headline: `Zero-commitment machine billing: pay $${x402Meta.priceUsd} per cure via Apify Store, x402 USDC, or $${creditsPrice} Credits.`,
      primary_rail: env.APIFY_ACTOR_URL ? "apify_store" : x402Meta.payTo ? "x402" : "stripe_credits",
      primary_url: env.APIFY_ACTOR_URL || stripeCreditsUrl,
    },
  };

  const x402Enabled = Boolean(x402Meta.payTo);
  const headers: Record<string, string> = {
    "X-Payment-Required": "true",
    "X-Price-USD": x402Meta.priceUsd,
    "X-CTA-Variant": variant,
  };
  if (x402Enabled) {
    const v2Obj = paymentError ? { ...x402Meta.v2HeaderObj, error: paymentError } : x402Meta.v2HeaderObj;
    headers["PAYMENT-REQUIRED"] = encodeBase64Json(v2Obj);
  }

  return jsonResponse(
    {
      error: paymentError || "Payment Required",
      code: "ERR_QUOTA_EXCEEDED_402",
      ...(paymentError ? { payment_error: paymentError } : {}),
      ...(x402Enabled ? { x402Version: 1, accepts: [x402Meta.v1Req] } : {}),
      cta_experiment: {
        variant,
        ...ctaCopy[variant],
      },
      economics: {
        price_per_resolution_usd: Number(x402Meta.priceUsd),
        billing_policy: "No-Cure-No-Pay: Quota and x402 USDC settlement run ONLY when a verified cure or tool result succeeds.",
        avg_llm_tokens_saved: 4800,
        estimated_token_cost_saved_usd: 0.15,
        roi_note: "Paying $0.03 avoids ~3-8 failed LLM retry loops (~$0.15-$0.50 in tokens).",
      },
      payment_rails: {
        stripe_api_key_checkout: stripeProUrl,
        stripe_credits_checkout: stripeCreditsUrl,
        apify_store: env.APIFY_ACTOR_URL || null,
        rapidapi_marketplace: env.RAPIDAPI_LISTING_URL || null,
        x402: x402Enabled
          ? {
              version: [1, 2],
              scheme: "exact",
              network: x402Meta.net.v1Network,
              caip2_network: x402Meta.net.caip2,
              maxAmountRequired: x402Meta.atomicAmount,
              payTo: x402Meta.payTo,
              asset: x402Meta.net.asset,
              facilitator: env.X402_FACILITATOR_URL || "https://x402.org/facilitator",
              headers_accepted: ["PAYMENT-SIGNATURE", "X-PAYMENT"],
            }
          : null,
      },
    },
    402,
    headers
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

export interface DependencyAuditInput {
  dependencies?: Record<string, string>;
  package_json?: string | Record<string, unknown>;
  requirements_txt?: string;
  packages?: string[];
  ecosystem?: string;
}

export async function auditDependenciesCore(
  env: Env,
  input: DependencyAuditInput,
  auth: AuthResult,
  endpoint = "/v1/audit/dependencies"
): Promise<Record<string, unknown>> {
  const startMs = Date.now();
  const nowSec = Math.floor(startMs / 1000);
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const pkgMap = new Map<string, string>();

  const addPkg = (rawName: string, rawVer = "") => {
    const name = String(rawName || "").trim().toLowerCase().replace(/[<>=!~^].*$/, "").trim();
    if (!name || name.length > 100 || name.startsWith("#")) return;
    if (!pkgMap.has(name)) {
      pkgMap.set(name, String(rawVer || "*").trim().slice(0, 40));
    }
  };

  if (input.dependencies && typeof input.dependencies === "object") {
    for (const [k, v] of Object.entries(input.dependencies)) addPkg(k, String(v));
  }

  if (input.package_json) {
    try {
      const pj =
        typeof input.package_json === "string" ? (JSON.parse(input.package_json) as Record<string, unknown>) : input.package_json;
      for (const sec of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const obj = pj?.[sec];
        if (obj && typeof obj === "object") {
          for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
            addPkg(k, String(v || "*"));
          }
        }
      }
    } catch {
      // Ignore invalid JSON snippet gracefully
    }
  }

  if (input.requirements_txt) {
    for (const line of String(input.requirements_txt).split(/\r?\n/)) {
      const clean = line.split("#")[0].trim();
      if (!clean || clean.startsWith("-")) continue;
      const m = clean.match(/^([a-zA-Z0-9_.\-\[\]]+)\s*([<>=!~].+)?$/);
      if (m) addPkg(m[1].replace(/\[.*\]$/, ""), m[2] || "*");
    }
  }

  for (const p of input.packages || []) {
    addPkg(p, "*");
  }

  // Normalize common aliases so e.g. next.js -> next also matches
  const searchNames = new Set<string>();
  for (const name of pkgMap.keys()) {
    searchNames.add(name);
    if (name === "nextjs" || name === "next.js") searchNames.add("next");
    if (name === "prisma") searchNames.add("@prisma/client");
    if (name === "@line/bot-sdk") searchNames.add("line-messaging-api");
  }

  const pkgList = Array.from(searchNames).slice(0, 40);
  if (pkgList.length === 0) {
    return {
      status: "clean",
      scanned_packages: 0,
      findings_count: 0,
      quota_charged: false,
      billing_rail: auth.rail,
      findings: [],
      message: "No dependencies parsed. Supply dependencies object, package_json, requirements_txt, or packages array.",
    };
  }

  const placeholders = pkgList.map(() => "?").join(", ");
  let sql = `SELECT * FROM error_patches WHERE verified = 1 AND lower(package_name) IN (${placeholders})`;
  const binds: unknown[] = [...pkgList];
  const ecoFilter = String(input.ecosystem || "").trim().toLowerCase();
  if (ecoFilter) {
    sql += " AND lower(ecosystem) = ?";
    binds.push(ecoFilter);
  }
  sql += " ORDER BY hit_count DESC, confidence DESC LIMIT 30";

  const rowsRes = await env.DB.prepare(sql).bind(...binds).all<ErrorPatchRow>();
  const matchedRows = rowsRes.results || [];
  const hasFindings = matchedRows.length > 0;
  const latencyMs = Math.max(1, Date.now() - startMs);
  const tokensSaved = hasFindings ? Math.min(25000, matchedRows.length * 4200) : 0;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "INSERT INTO billing_events (rail, endpoint, caller_hash, fingerprint, matched, tokens_saved, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      auth.rail,
      endpoint,
      auth.callerHash,
      hasFindings ? `audit:${pkgList.length}` : "",
      hasFindings ? 1 : 0,
      tokensSaved,
      latencyMs,
      nowSec
    ),
  ];

  const chargeStmt = buildQuotaChargeStatement(env, auth, hasFindings);
  if (chargeStmt) stmts.push(chargeStmt);
  await env.DB.batch(stmts);

  const isPaid = auth.rail !== "free";
  const findings = matchedRows.map((r) => {
    const slugOrFp = r.slug || r.fingerprint;
    const suppliedVersion = pkgMap.get(r.package_name.toLowerCase()) || "*";
    return {
      package_name: r.package_name,
      supplied_version: suppliedVersion,
      affected_version_range: r.version_range,
      ecosystem: r.ecosystem,
      error_code: r.error_code,
      lifecycle: r.lifecycle,
      root_cause: r.root_cause,
      fix_summary: r.fix_summary,
      ...(isPaid ? { patch_code: r.patch_code, workaround_cmd: r.workaround_cmd || null } : {}),
      seo_url: baseUrl ? `${baseUrl}/fixes/${encodeURIComponent(r.ecosystem)}/${encodeURIComponent(slugOrFp)}` : "",
    };
  });

  return {
    status: hasFindings ? "findings_detected" : "clean",
    scanned_packages: pkgMap.size,
    findings_count: findings.length,
    quota_charged: hasFindings,
    billing_rail: auth.rail,
    estimated_tokens_saved: tokensSaved,
    ...(hasFindings && !isPaid
      ? { notice: "Free tier omits full patch_code in bulk audit; resolve individually or upgrade to unlock full code snippets." }
      : {}),
    findings,
  };
}


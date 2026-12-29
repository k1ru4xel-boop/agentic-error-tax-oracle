import {
  DEFAULT_WATCH_REPOS,
  ensureWatchReposSeeded,
  notifyIndexNow,
  runAutonomousHarvest,
  runEvolutionarySelection,
  upsertPatch,
} from "./harvester";
import { handleMcpRpc } from "./mcp";
import { renderLlmsTxt, renderOpenApiSpec } from "./openapi";
import {
  renderAdminDashboard,
  renderCheckoutSuccessPage,
  renderFixDetailPage,
  renderLandingPage,
  renderSitemapXml,
  renderTermsPage,
  renderTokushohoPage,
} from "./pages";
import {
  auditDependenciesCore,
  authenticateRequest,
  buildPaymentRequiredResponse,
  buildQuotaChargeStatement,
  buildQuotaNotice,
  buildX402Requirements,
  readRuntimeConfig,
  recordExplicitFeedback,
  resolveErrorCore,
  safeInsertBillingEvent,
  settleX402Payment,
} from "./resolver";
import { executePromotedTool, PROMOTED_TOOL_CATALOG } from "./tools";
import { CtaVariant, Env } from "./types";
import {
  generateSecureKey,
  jsonResponse,
  parseCookies,
  sha256Hex,
  timingSafeEqual,
  verifyStripeSignature,
} from "./utils";

const MONTH_SECONDS = 30 * 86400;

function isAdmin(request: Request, env: Env): boolean {
  // Fail-closed: ADMIN_TOKEN 未設定時は管理画面を絶対公開しない
  if (!env.ADMIN_TOKEN) return false;
  const url = new URL(request.url);
  const cookies = parseCookies(request.headers.get("Cookie"));
  const supplied =
    url.searchParams.get("token") ||
    request.headers.get("X-Admin-Token") ||
    cookies["eto_admin"] ||
    "";
  return timingSafeEqual(supplied, env.ADMIN_TOKEN);
}

function isValidIngest(request: Request, env: Env): boolean {
  if (!env.INGEST_SECRET) return false;
  const header = request.headers.get("X-Ingest-Secret") || "";
  return timingSafeEqual(header, env.INGEST_SECRET);
}

function discoveryJson(data: unknown, maxAge = 3600): Response {
  return jsonResponse(data, 200, {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": `public, max-age=${maxAge}`,
  });
}

function extractApiKeyFromRequest(request: Request): string {
  const direct = request.headers.get("X-API-Key");
  if (direct) return direct.trim();
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return new URL(request.url).searchParams.get("api_key")?.trim() || "";
}

async function createStripeCheckoutSession(
  env: Env,
  opts: { plan?: string; currency?: string; email?: string; source?: string; variant?: string }
): Promise<{ ok: boolean; status: number; url?: string; id?: string; plan: string; currency: string; error?: string }> {
  const plan = opts.plan === "credits" ? "credits" : "pro";
  const currency = opts.currency === "jpy" ? "jpy" : "usd";
  const source = String(opts.source || "direct").slice(0, 40);
  const variant = String(opts.variant || "roi_first").slice(0, 40);
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

  if (!env.STRIPE_SECRET_KEY) {
    const fallbackUrl =
      plan === "credits" ? env.STRIPE_CREDITS_PAYMENT_LINK || env.STRIPE_PAYMENT_LINK : env.STRIPE_PAYMENT_LINK;
    if (fallbackUrl) {
      return { ok: true, status: 200, url: fallbackUrl, plan, currency };
    }
    return {
      ok: false,
      status: 503,
      plan,
      currency,
      error: "Stripe is not configured yet (set STRIPE_SECRET_KEY or STRIPE_PAYMENT_LINK).",
    };
  }

  const form = new URLSearchParams();
  form.set("success_url", `${baseUrl}/v1/checkout/success?session_id={CHECKOUT_SESSION_ID}`);
  form.set("cancel_url", `${baseUrl}/#connect`);
  if (opts.email) form.set("customer_email", opts.email);

  const creditsCalls = Math.max(100, Number(env.STRIPE_CREDITS_CALLS || "500"));
  if (plan === "credits") {
    form.set("mode", "payment");
    form.set("customer_creation", "always");
    form.set("metadata[plan]", "credits");
    form.set("metadata[calls]", String(creditsCalls));
    form.set("metadata[source]", source);
    form.set("metadata[variant]", variant);
    if (env.STRIPE_CREDITS_PRICE_ID) {
      form.set("line_items[0][price]", env.STRIPE_CREDITS_PRICE_ID);
      form.set("line_items[0][quantity]", "1");
    } else {
      const unitAmount =
        currency === "jpy"
          ? String(Math.round(Number(env.STRIPE_CREDITS_PRICE_JPY || "1500")))
          : String(Math.round(Number(env.STRIPE_CREDITS_PRICE_USD || "9") * 100));
      form.set("line_items[0][price_data][currency]", currency);
      form.set("line_items[0][price_data][unit_amount]", unitAmount);
      form.set(
        "line_items[0][price_data][product_data][name]",
        `ErrorTax Oracle ${creditsCalls}-Call Credit Pack (No-Cure-No-Pay)`
      );
      form.set("line_items[0][quantity]", "1");
    }
  } else {
    form.set("mode", "subscription");
    form.set("metadata[plan]", "pro");
    form.set("metadata[calls]", "50000");
    form.set("metadata[source]", source);
    form.set("metadata[variant]", variant);
    if (env.STRIPE_PRO_PRICE_ID) {
      form.set("line_items[0][price]", env.STRIPE_PRO_PRICE_ID);
      form.set("line_items[0][quantity]", "1");
    } else {
      const unitAmount =
        currency === "jpy"
          ? String(Math.round(Number(env.STRIPE_PRO_PRICE_JPY || "2980")))
          : String(Math.round(Number(env.STRIPE_PRO_PRICE_USD || "19") * 100));
      form.set("line_items[0][price_data][currency]", currency);
      form.set("line_items[0][price_data][unit_amount]", unitAmount);
      form.set("line_items[0][price_data][recurring][interval]", "month");
      form.set("line_items[0][price_data][product_data][name]", "ErrorTax Oracle Pro API Key (50,000 calls/mo)");
      form.set("line_items[0][quantity]", "1");
    }
  }

  try {
    const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const j = (await res.json()) as { id?: string; url?: string; error?: { message?: string } };
    if (!res.ok || !j.url) {
      return {
        ok: false,
        status: res.status || 502,
        plan,
        currency,
        error: j.error?.message || "Failed to create Stripe Checkout Session",
      };
    }
    return { ok: true, status: 200, url: j.url, id: j.id, plan, currency };
  } catch {
    return { ok: false, status: 502, plan, currency, error: "Stripe API unreachable" };
  }
}

async function sendApiKeyEmail(
  env: Env,
  toEmail: string,
  apiKey: string,
  plan = "pro",
  limit = 50000
): Promise<void> {
  if (!env.RESEND_API_KEY || !toEmail) return;
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const from = env.MAIL_FROM || "ErrorTax Oracle <noreply@errortax-oracle.local>";
  const quotaLine =
    plan === "credits"
      ? `Prepaid Credits: ${limit.toLocaleString()} successful resolutions/tool calls (never expires on 30-day cycle)`
      : `Monthly Quota: ${limit.toLocaleString()} resolutions / 30 days (auto-resets every cycle)`;
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from,
        to: [toEmail],
        subject: `Your ${env.ORACLE_NAME || "ErrorTax Oracle"} ${plan === "credits" ? "Credits" : "Pro"} API Key`,
        text: [
          `Thank you for purchasing ${env.ORACLE_NAME || "ErrorTax Oracle"} (${plan})!`,
          ``,
          `Your API Key: ${apiKey}`,
          quotaLine,
          ``,
          `REST usage: header "X-API-Key: ${apiKey}" on POST ${baseUrl}/v1/resolve or ${baseUrl}/v1/tools/execute`,
          `MCP endpoint: ${baseUrl}/mcp (with header "X-API-Key: ${apiKey}")`,
          `Check quota anytime: GET ${baseUrl}/v1/keys/usage (header "X-API-Key: ${apiKey}")`,
        ].join("\n"),
      }),
    });
  } catch {
    // Email fallback failure must not fail webhook ACK; buyer can still retrieve key on /v1/checkout/success
  }
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runAutonomousHarvest(env));
  },

  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "Content-Type, Authorization, X-API-Key, X-RapidAPI-Proxy-Secret, X-RapidAPI-User, X-Apify-Secret, X-PAYMENT, PAYMENT-SIGNATURE, Payment-Authorization, X-Admin-Token, X-Ingest-Secret, Mcp-Session-Id",
          "Access-Control-Expose-Headers":
            "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-Billing-Rail, X-Free-Remaining, X-Payment-Required, X-Price-USD, X-CTA-Variant",
        },
      });
    }

    // 1. Public Discovery + Programmatic SEO + Agent/MCP/x402 Manifests
    if (request.method === "GET" && path === "/") return renderLandingPage(env);
    if (request.method === "GET" && path === "/robots.txt") {
      const baseRobots = (env.PUBLIC_BASE_URL || url.origin || "").replace(/\/$/, "");
      return new Response(
        [
          "User-agent: *",
          "Allow: /",
          "Disallow: /admin",
          "Disallow: /v1/internal/",
          "",
          `Sitemap: ${baseRobots}/sitemap.xml`,
        ].join("\n"),
        {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        }
      );
    }
    if (request.method === "GET" && path === "/tokushoho") return renderTokushohoPage(env);
    if (request.method === "GET" && path === "/terms") return renderTermsPage(env);
    if (request.method === "GET" && path === "/sitemap.xml") return renderSitemapXml(env);
    if (request.method === "GET" && path === "/openapi.json") return renderOpenApiSpec(env);
    if (request.method === "GET" && path === "/llms.txt") return renderLlmsTxt(env);
    if (
      request.method === "GET" &&
      env.INDEXNOW_KEY &&
      path === `/${env.INDEXNOW_KEY.trim()}.txt`
    ) {
      return new Response(env.INDEXNOW_KEY.trim(), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" },
      });
    }

    const base = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
    if (request.method === "GET" && path === "/.well-known/mcp.json") {
      return discoveryJson({
        $schema: "https://modelcontextprotocol.io/schemas/server-card/v1.0",
        name: "agentic-error-tax-oracle",
        version: "2.2.0",
        protocolVersion: "2025-11-25",
        endpoint: `${base}/mcp`,
        transport: "streamable-http",
        serverInfo: {
          name: env.ORACLE_NAME || "ErrorTax Oracle",
          version: "2.2.0",
          description: "Deterministic code fix patches, dependency audit, and Japanese M2M execution tools (No-Cure-No-Pay).",
          homepage: `${base}/`,
        },
        capabilities: { tools: true, resources: false, prompts: false },
        openapi: `${base}/openapi.json`,
        sitemap: `${base}/sitemap.xml`,
      });
    }

    if (
      request.method === "GET" &&
      (path === "/.well-known/mcp/server-card.json" || path === "/mcp/server-card")
    ) {
      const runtimeCfg = await readRuntimeConfig(env);
      return discoveryJson({
        $schema: "https://modelcontextprotocol.io/schemas/server-card/v1.0",
        version: "1.0",
        protocolVersion: "2025-11-25",
        serverInfo: {
          name: "io.github.k1ru4xel-boop/agentic-error-tax-oracle",
          version: "2.2.0",
          description: "Deterministic verified fix patches, dependency audit, and Japanese M2M tools (No-Cure-No-Pay).",
          homepage: `${base}/`,
        },
        transport: {
          type: "streamable-http",
          url: `${base}/mcp`,
        },
        capabilities: { tools: true, resources: false, prompts: false },
        authentication: {
          required: false,
          free_daily_quota: runtimeCfg.freeDailyQuota,
          methods: ["x-api-key", "bearer", "x402", "rapidapi", "apify"],
        },
      });
    }

    if (request.method === "GET" && path === "/.well-known/mcp") {
      return discoveryJson({
        mcp_version: "2025-11-25",
        endpoints: [
          {
            url: `${base}/mcp`,
            transport: "streamable-http",
            capabilities: ["tools"],
            auth: {
              type: "optional_api_key_or_x402",
              header: "X-API-Key",
              checkout_url: `${base}/v1/checkout/start`,
            },
          },
        ],
      });
    }

    if (request.method === "GET" && path === "/.well-known/glama.json") {
      return discoveryJson({
        $schema: "https://glama.ai/mcp/schemas/connector.json",
        claim: "k1ru4xel-boop",
        maintainers: ["k1ru4xel-boop"],
        endpoint: `${base}/mcp`,
      });
    }

    if (request.method === "GET" && (path === "/.well-known/x402" || path === "/.well-known/x402.json")) {
      const nowIso = new Date().toISOString();
      const x402Configured = Boolean((env.X402_PAY_TO_ADDRESS || "").trim());
      const makeEntry = (endpointPath: string, desc: string, requiredFields: string[], properties: Record<string, unknown>) => {
        const reqInfo = buildX402Requirements(env, `${base}${endpointPath}`);
        return {
          resource: `${base}${endpointPath}`,
          priceUsd: `$${reqInfo.priceUsd}`,
          accepts: x402Configured ? [reqInfo.v2Req] : [],
          lastUpdated: nowIso,
          extensions: {
            bazaar: {
              input: {
                method: endpointPath === "/v1/patches" ? "GET" : "POST",
                body: { schema: { type: "object", required: requiredFields, properties } },
              },
            },
          },
        };
      };
      return discoveryJson({
        x402Version: 2,
        configured: x402Configured,
        facilitator: env.X402_FACILITATOR_URL || "https://x402.org/facilitator",
        policy: "No-Cure-No-Pay: verified upfront via /verify, settled ONLY when cure or tool execution succeeds.",
        resources: [
          makeEntry("/v1/resolve", "Deterministic fix patch resolution", ["error_message"], {
            error_message: { type: "string" },
            ecosystem: { type: "string" },
            package_name: { type: "string" },
          }),
          makeEntry("/v1/tools/execute", "Execute deterministic Japanese M2M tool", ["tool", "params"], {
            tool: { type: "string", enum: PROMOTED_TOOL_CATALOG.map((t) => t.name) },
            params: { type: "object" },
          }),
          makeEntry("/v1/patches", "Search full verified patches by package or ecosystem", [], {
            package_name: { type: "string" },
            ecosystem: { type: "string" },
          }),
        ],
      });
    }

    if (request.method === "GET" && (path === "/.well-known/agentic-commerce.json" || path === "/api/v1/catalog")) {
      const hasStripeDynamic = Boolean(env.STRIPE_SECRET_KEY);
      const stripeProUrl = env.STRIPE_PAYMENT_LINK || (hasStripeDynamic ? `${base}/v1/checkout/start?plan=pro` : null);
      const stripeCreditsUrl =
        env.STRIPE_CREDITS_PAYMENT_LINK || (hasStripeDynamic ? `${base}/v1/checkout/start?plan=credits` : null);
      const creditsCalls = Number(env.STRIPE_CREDITS_CALLS || "500");
      const runtimeCfg = await readRuntimeConfig(env);

      return discoveryJson({
        seller: {
          name: env.ORACLE_NAME || "ErrorTax Oracle",
          homepage: `${base}/`,
          mcp_endpoint: `${base}/mcp`,
          openapi: `${base}/openapi.json`,
        },
        billing_policy: "No-Cure-No-Pay (cache miss does NOT consume quota or settle x402 USDC)",
        rails: {
          free_sandbox: {
            enabled: runtimeCfg.freeDailyQuota > 0,
            daily_hits: runtimeCfg.freeDailyQuota,
            cta_variant_mode: runtimeCfg.ctaVariantSetting,
          },
          stripe_pro: {
            enabled: Boolean(stripeProUrl),
            checkout_url: stripeProUrl,
            price_usd: Number(env.STRIPE_PRO_PRICE_USD || "19"),
            price_jpy: Number(env.STRIPE_PRO_PRICE_JPY || "2980"),
            calls_per_month: 50000,
          },
          stripe_credits: {
            enabled: Boolean(stripeCreditsUrl),
            checkout_url: stripeCreditsUrl,
            price_usd: Number(env.STRIPE_CREDITS_PRICE_USD || "9"),
            price_jpy: Number(env.STRIPE_CREDITS_PRICE_JPY || "1500"),
            included_calls: creditsCalls,
          },
          x402: {
            enabled: Boolean((env.X402_PAY_TO_ADDRESS || "").trim()),
            network: env.X402_NETWORK || "base",
            pay_to: env.X402_PAY_TO_ADDRESS || null,
            price_usd: Number(env.PRICE_PER_CALL_USD || "0.03"),
            discovery: `${base}/.well-known/x402`,
          },
          apify_store: {
            enabled: Boolean((env.APIFY_ACTOR_URL || "").trim()),
            actor_url: env.APIFY_ACTOR_URL || null,
            pricing_model: "Pay-Per-Event (oracle-resolution)",
          },
          rapidapi: {
            enabled: Boolean((env.RAPIDAPI_LISTING_URL || "").trim()),
            listing_url: env.RAPIDAPI_LISTING_URL || null,
          },
        },
      });
    }

    if (request.method === "GET" && path.startsWith("/fixes/")) {
      const parts = path.slice("/fixes/".length).split("/").filter(Boolean);
      if (parts.length === 2) {
        return renderFixDetailPage(env, decodeURIComponent(parts[0]), decodeURIComponent(parts[1]));
      }
      return new Response("Not Found", { status: 404 });
    }

    // 2. Stripe Checkout / Billing Portal / Key Usage & Safe Self-Recovery
    if ((request.method === "GET" || request.method === "HEAD") && path === "/v1/checkout/start") {
      if (request.method === "HEAD") {
        const available = Boolean(env.STRIPE_SECRET_KEY || env.STRIPE_PAYMENT_LINK || env.STRIPE_CREDITS_PAYMENT_LINK);
        return new Response(null, { status: available ? 200 : 503 });
      }
      const plan = url.searchParams.get("plan") || "pro";
      const currency = url.searchParams.get("currency") || "usd";
      const email = url.searchParams.get("email") || undefined;
      const source = url.searchParams.get("source") || "direct";
      const variant = url.searchParams.get("variant") || "roi_first";
      const res = await createStripeCheckoutSession(env, { plan, currency, email, source, variant });
      const callerIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
      const ch = (await sha256Hex(`checkout:${callerIp}`)).slice(0, 16);
      await safeInsertBillingEvent(env, {
        rail: "checkout_start",
        endpoint: "/v1/checkout/start",
        callerHash: ch,
        matched: res.ok ? 1 : 0,
        meta: { plan: res.plan, currency: res.currency, source, variant },
      });
      if (res.ok && res.url) {
        return Response.redirect(res.url, 302);
      }
      return jsonResponse({ error: res.error || "Checkout unavailable" }, res.status);
    }

    if (request.method === "POST" && path === "/v1/checkout/session") {
      const body = (await request.json().catch(() => ({}))) as {
        plan?: string;
        currency?: string;
        email?: string;
        source?: string;
        variant?: string;
      };
      const source = body?.source || "api";
      const variant = body?.variant || "roi_first";
      const res = await createStripeCheckoutSession(env, { ...(body || {}), source, variant });
      const callerIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
      const ch = (await sha256Hex(`checkout:${callerIp}`)).slice(0, 16);
      await safeInsertBillingEvent(env, {
        rail: "checkout_start",
        endpoint: "/v1/checkout/session",
        callerHash: ch,
        matched: res.ok ? 1 : 0,
        meta: { plan: res.plan, currency: res.currency, source, variant },
      });
      if (!res.ok) return jsonResponse({ error: res.error }, res.status);
      return jsonResponse({
        checkout_url: res.url,
        session_id: res.id || null,
        plan: res.plan,
        currency: res.currency,
      });
    }

    // Stripe Checkout 完了直後のAPIキー即時表示画面
    if (request.method === "GET" && path === "/v1/checkout/success") {
      return renderCheckoutSuccessPage(env, url.searchParams.get("session_id") || "");
    }

    // 安全なAPIキー再確認（高エントロピー session_id 照合 または RESEND 経由のメール再送のみ）
    if (request.method === "POST" && path === "/v1/keys/recover") {
      const body = (await request.json().catch(() => null)) as {
        session_id?: string;
        email?: string;
      } | null;
      const sessionId = String(body?.session_id || "").trim();
      const email = String(body?.email || "").trim().toLowerCase();

      if (sessionId) {
        if (sessionId.length < 16) {
          return jsonResponse({ error: "Invalid Stripe checkout session_id" }, 400);
        }
        let keyRow = await env.DB.prepare(
          "SELECT api_key, plan, monthly_limit, usage_count, active FROM api_keys WHERE stripe_checkout_session_id = ? LIMIT 1"
        )
          .bind(sessionId)
          .first<{ api_key: string; plan: string; monthly_limit: number; usage_count: number; active: number }>();

        if (!keyRow && env.STRIPE_SECRET_KEY) {
          try {
            const sRes = await fetch(
              `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
              { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } }
            );
            if (sRes.ok) {
              const s = (await sRes.json()) as {
                mode?: string;
                payment_status?: string;
                customer?: string;
                subscription?: string;
                customer_email?: string;
                customer_details?: { email?: string };
                metadata?: { plan?: string; calls?: string };
              };
              if (s.payment_status === "paid") {
                const isCredits = s.mode === "payment" || s.metadata?.plan === "credits";
                const plan = isCredits ? "credits" : s.metadata?.plan || "pro";
                const limit = Math.max(
                  10,
                  Number(s.metadata?.calls || (isCredits ? env.STRIPE_CREDITS_CALLS || "500" : "50000"))
                );
                const newKey = generateSecureKey(isCredits ? "eto_crd_" : "eto_pro_");
                const nowSec = Math.floor(Date.now() / 1000);
                await env.DB.prepare(
                  `INSERT OR IGNORE INTO api_keys (
                    api_key, owner_email, plan, monthly_limit, usage_count, period_start,
                    stripe_customer_id, stripe_subscription_id, stripe_checkout_session_id, active, created_at
                  ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?)`
                )
                  .bind(
                    newKey,
                    s.customer_details?.email || s.customer_email || "",
                    plan,
                    limit,
                    nowSec,
                    String(s.customer || ""),
                    String(s.subscription || ""),
                    sessionId,
                    nowSec
                  )
                  .run();

                keyRow = await env.DB.prepare(
                  "SELECT api_key, plan, monthly_limit, usage_count, active FROM api_keys WHERE stripe_checkout_session_id = ? LIMIT 1"
                )
                  .bind(sessionId)
                  .first<{ api_key: string; plan: string; monthly_limit: number; usage_count: number; active: number }>();
              }
            }
          } catch {}
        }

        if (!keyRow) {
          return jsonResponse({ error: "No paid API key found for this session_id yet" }, 404);
        }
        return jsonResponse({
          ok: true,
          api_key: keyRow.api_key,
          plan: keyRow.plan,
          monthly_limit: keyRow.monthly_limit,
          usage_count: keyRow.usage_count,
          active: keyRow.active === 1,
        });
      }

      if (email && email.includes("@")) {
        if (!env.RESEND_API_KEY) {
          return jsonResponse({
            ok: false,
            email_delivery_configured: false,
            message:
              "Email resend is not enabled on this deployment. Recover your key using your Stripe Checkout session_id (cs_live_...) or /v1/checkout/success?session_id=... URL.",
          });
        }
        const rows = await env.DB.prepare(
          "SELECT api_key, plan, monthly_limit FROM api_keys WHERE lower(owner_email) = ? AND active = 1 ORDER BY created_at DESC LIMIT 3"
        )
          .bind(email)
          .all<{ api_key: string; plan: string; monthly_limit: number }>();
        for (const r of rows.results || []) {
          const emailJob = sendApiKeyEmail(env, email, r.api_key, r.plan, r.monthly_limit);
          if (ctx) ctx.waitUntil(emailJob);
          else await emailJob;
        }
        return jsonResponse({
          ok: true,
          email_delivery_configured: true,
          message: "If an active key exists for this email address, it has been sent.",
        });
      }

      return jsonResponse({ error: "Provide session_id (cs_live_...) or email" }, 400);
    }

    if (request.method === "GET" && path === "/v1/keys/usage") {
      const apiKey = extractApiKeyFromRequest(request);
      if (!apiKey) return jsonResponse({ error: "Missing X-API-Key or Bearer token" }, 401);
      const row = await env.DB.prepare(
        "SELECT plan, monthly_limit, usage_count, period_start, stripe_customer_id, active FROM api_keys WHERE api_key = ?"
      )
        .bind(apiKey)
        .first<{
          plan: string;
          monthly_limit: number;
          usage_count: number;
          period_start: number;
          stripe_customer_id: string;
          active: number;
        }>();
      if (!row) return jsonResponse({ error: "Invalid API key" }, 401);
      const remaining = Math.max(0, Number(row.monthly_limit || 0) - Number(row.usage_count || 0));
      const resetsAt = row.plan === "credits" ? null : (row.period_start || 0) + MONTH_SECONDS;
      return jsonResponse({
        active: row.active === 1,
        plan: row.plan,
        monthly_limit: row.monthly_limit,
        usage_count: row.usage_count,
        remaining,
        period_start: row.period_start,
        resets_at: resetsAt,
        has_billing_portal: Boolean(env.STRIPE_SECRET_KEY && row.stripe_customer_id),
      });
    }

    if (request.method === "POST" && path === "/v1/billing/portal") {
      if (!env.STRIPE_SECRET_KEY) return jsonResponse({ error: "STRIPE_SECRET_KEY not configured" }, 503);
      const body = (await request.json().catch(() => ({}))) as { api_key?: string };
      const apiKey = extractApiKeyFromRequest(request) || String(body?.api_key || "").trim();
      if (!apiKey) return jsonResponse({ error: "API key required" }, 401);
      const row = await env.DB.prepare(
        "SELECT stripe_customer_id FROM api_keys WHERE api_key = ? LIMIT 1"
      )
        .bind(apiKey)
        .first<{ stripe_customer_id: string }>();
      if (!row || !row.stripe_customer_id) {
        return jsonResponse({ error: "No Stripe customer record associated with this key" }, 404);
      }
      const form = new URLSearchParams();
      form.set("customer", row.stripe_customer_id);
      form.set("return_url", `${base}/#connect`);
      const pRes = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });
      const pJson = (await pRes.json()) as { url?: string; error?: { message?: string } };
      if (!pRes.ok || !pJson.url) {
        return jsonResponse({ error: pJson.error?.message || "Failed to create portal session" }, pRes.status || 502);
      }
      return jsonResponse({ url: pJson.url });
    }

    // 3. Public Telemetry Stats
    if (request.method === "GET" && path === "/v1/stats") {
      const [p, b] = await Promise.all([
        env.DB.prepare(
          `SELECT
            COUNT(*) as verified_patches,
            SUM(CASE WHEN lifecycle = 'promoted' THEN 1 ELSE 0 END) as promoted_patches,
            SUM(CASE WHEN lifecycle = 'candidate' THEN 1 ELSE 0 END) as candidate_patches
           FROM error_patches WHERE verified = 1`
        ).first(),
        env.DB.prepare(
          "SELECT COUNT(*) as total_queries, COALESCE(SUM(matched), 0) as total_resolved, COALESCE(SUM(tokens_saved), 0) as total_tokens_saved FROM billing_events"
        ).first(),
      ]);
      return jsonResponse({ ...p, ...b });
    }

    // 3b. Dependency Batch Audit (No-Cure-No-Pay: 0 findings consumes zero quota)
    if (request.method === "POST" && path === "/v1/audit/dependencies") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await safeInsertBillingEvent(env, {
          rail: "blocked_402",
          endpoint: "/v1/audit/dependencies",
          callerHash: auth.callerHash,
          meta: { variant: auth.ctaVariant || "roi_first" },
        });
        return buildPaymentRequiredResponse(env, auth.paymentError, request.url, {
          ctaVariant: auth.ctaVariant,
        });
      }

      const body = (await request.json().catch(() => null)) as {
        dependencies?: Record<string, string>;
        package_json?: string | Record<string, unknown>;
        requirements_txt?: string;
        packages?: string[];
        ecosystem?: string;
      } | null;
      if (!body) {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }

      const result = await auditDependenciesCore(env, body, auth, "/v1/audit/dependencies");
      const charged = result.status === "findings_detected";
      let settleHeaders: Record<string, string> = {};
      if (auth.x402Pending && charged) {
        const settle = await settleX402Payment(env, auth.x402Pending);
        if (!settle.settled) {
          return buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url, {
            ctaVariant: auth.ctaVariant,
          });
        }
        settleHeaders = settle.headers;
      }

      const remainingAfter =
        auth.remainingFree !== undefined
          ? Math.max(0, auth.remainingFree - (charged ? 1 : 0))
          : undefined;
      const quotaNotice = buildQuotaNotice(env, auth, charged);
      const payload = quotaNotice ? { ...result, quota_notice: quotaNotice } : result;

      return jsonResponse(payload, 200, {
        "X-Billing-Rail": auth.rail,
        ...(remainingAfter !== undefined ? { "X-Free-Remaining": String(remainingAfter) } : {}),
        ...(auth.ctaVariant ? { "X-CTA-Variant": auth.ctaVariant } : {}),
        ...settleHeaders,
      });
    }

    // 4. Core Monetized Endpoint: POST /v1/resolve (No-Cure-No-Pay)
    if (request.method === "POST" && path === "/v1/resolve") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await safeInsertBillingEvent(env, {
          rail: "blocked_402",
          endpoint: "/v1/resolve",
          callerHash: auth.callerHash,
          meta: { variant: auth.ctaVariant || "roi_first" },
        });
        return buildPaymentRequiredResponse(env, auth.paymentError, request.url, {
          ctaVariant: auth.ctaVariant,
        });
      }

      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || !body.error_message) {
        return jsonResponse({ error: "Missing required field: error_message" }, 400);
      }

      const result = await resolveErrorCore(
        env,
        {
          error_message: String(body.error_message),
          ecosystem: String(body.ecosystem || ""),
          package_name: String(body.package_name || ""),
          package_version: String(body.package_version || ""),
          error_code: String(body.error_code || ""),
        },
        auth,
        "/v1/resolve",
        ctx
      );

      let settleHeaders: Record<string, string> = {};
      if (auth.x402Pending && result.status === "resolved") {
        const settle = await settleX402Payment(env, auth.x402Pending);
        if (!settle.settled) {
          return buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url, {
            ctaVariant: auth.ctaVariant,
          });
        }
        settleHeaders = settle.headers;
      }

      const chargedFree = result.status === "resolved";
      const remainingAfter =
        auth.remainingFree !== undefined
          ? Math.max(0, auth.remainingFree - (chargedFree ? 1 : 0))
          : undefined;
      const quotaNotice = buildQuotaNotice(env, auth, chargedFree);
      const payload = quotaNotice ? { ...result, quota_notice: quotaNotice } : result;

      return jsonResponse(payload, 200, {
        "X-Billing-Rail": auth.rail,
        ...(remainingAfter !== undefined ? { "X-Free-Remaining": String(remainingAfter) } : {}),
        ...(auth.ctaVariant ? { "X-CTA-Variant": auth.ctaVariant } : {}),
        ...settleHeaders,
      });
    }

    // 5. Promoted Deterministic Japanese M2M Execution Tools: POST /v1/tools/execute
    if (request.method === "POST" && path === "/v1/tools/execute") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await safeInsertBillingEvent(env, {
          rail: "blocked_402",
          endpoint: "/v1/tools/execute",
          callerHash: auth.callerHash,
          meta: { variant: auth.ctaVariant || "roi_first" },
        });
        return buildPaymentRequiredResponse(env, auth.paymentError, request.url, {
          ctaVariant: auth.ctaVariant,
        });
      }

      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || !body.tool) {
        return jsonResponse({ error: "Missing required field: tool" }, 400);
      }

      const execRes = await executePromotedTool(
        env,
        {
          tool: String(body.tool),
          params: (body.params as Record<string, unknown>) || {},
        },
        auth
      );

      let settleHeaders: Record<string, string> = {};
      if (auth.x402Pending && execRes.ok) {
        const settle = await settleX402Payment(env, auth.x402Pending);
        if (!settle.settled) {
          return buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url, {
            ctaVariant: auth.ctaVariant,
          });
        }
        settleHeaders = settle.headers;
      }

      const remainingAfter =
        auth.remainingFree !== undefined
          ? Math.max(0, auth.remainingFree - (execRes.ok ? 1 : 0))
          : undefined;
      const quotaNotice = execRes.ok ? buildQuotaNotice(env, auth, true) : undefined;
      const payload = quotaNotice ? { ...execRes.body, quota_notice: quotaNotice } : execRes.body;

      return jsonResponse(payload, execRes.status, {
        "X-Billing-Rail": auth.rail,
        ...(remainingAfter !== undefined ? { "X-Free-Remaining": String(remainingAfter) } : {}),
        ...(auth.ctaVariant ? { "X-CTA-Variant": auth.ctaVariant } : {}),
        ...settleHeaders,
      });
    }

    // 6. Explicit Resolution Feedback Endpoint
    if (request.method === "POST" && path === "/v1/feedback") {
      const body = (await request.json().catch(() => null)) as {
        resolution_id?: string;
        helpful?: boolean;
      } | null;
      if (!body || !body.resolution_id || typeof body.helpful !== "boolean") {
        return jsonResponse({ error: "resolution_id (string) and helpful (boolean) are required" }, 400);
      }
      const res = await recordExplicitFeedback(env, String(body.resolution_id), body.helpful);
      return jsonResponse(res);
    }

    // 7. Verified Patch Search Endpoint (有料レールのみ完全パッチ返却・無料はサマリのみ)
    if (request.method === "GET" && path === "/v1/patches") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await safeInsertBillingEvent(env, {
          rail: "blocked_402",
          endpoint: "/v1/patches",
          callerHash: auth.callerHash,
          matched: 0,
          tokensSaved: 0,
        });
        return buildPaymentRequiredResponse(env, auth.paymentError, request.url);
      }

      const pkg = (url.searchParams.get("package_name") || "").toLowerCase();
      const eco = (url.searchParams.get("ecosystem") || "").toLowerCase();
      const isPaid = auth.rail !== "free";
      const cols = isPaid
        ? "ecosystem, slug, package_name, version_range, error_code, error_pattern, root_cause, fix_summary, patch_code, workaround_cmd, confidence, lifecycle, source_url"
        : "ecosystem, slug, package_name, version_range, error_code, error_pattern, root_cause, fix_summary, confidence, lifecycle";

      let sql = `SELECT ${cols} FROM error_patches WHERE verified = 1`;
      const binds: unknown[] = [];
      if (pkg) {
        sql += " AND lower(package_name) LIKE ?";
        binds.push(`%${pkg}%`);
      }
      if (eco) {
        sql += " AND lower(ecosystem) = ?";
        binds.push(eco);
      }
      sql += ` ORDER BY hit_count DESC LIMIT ${isPaid ? 30 : 5}`;
      const rows = await env.DB.prepare(sql).bind(...binds).all();
      const patches = rows.results || [];
      const hasMatches = patches.length > 0;

      let settleHeaders: Record<string, string> = {};
      if (auth.x402Pending && hasMatches) {
        const settle = await settleX402Payment(env, auth.x402Pending);
        if (!settle.settled) {
          return buildPaymentRequiredResponse(env, settle.reason || "x402 settlement failed", request.url);
        }
        settleHeaders = settle.headers;
      }

      await safeInsertBillingEvent(env, {
        rail: auth.rail,
        endpoint: "/v1/patches",
        callerHash: auth.callerHash,
        matched: hasMatches ? 1 : 0,
        tokensSaved: hasMatches ? 1000 : 0,
        meta: { count: patches.length },
      });
      const chargeStmt = buildQuotaChargeStatement(env, auth, hasMatches);
      if (chargeStmt) await chargeStmt.run();
      const quotaNotice = buildQuotaNotice(env, auth, hasMatches);

      return jsonResponse(
        {
          billing_rail: auth.rail,
          quota_charged: hasMatches,
          ...(quotaNotice ? { quota_notice: quotaNotice } : {}),
          ...(isPaid ? {} : { notice: "Free tier returns patch summaries only (max 5). Upgrade for full patch_code." }),
          patches,
        },
        200,
        {
          "X-Billing-Rail": auth.rail,
          "X-CTA-Variant": auth.ctaVariant || "roi_first",
          ...settleHeaders,
        }
      );
    }

    // 8. Native AI Agent Endpoint: POST /mcp & GET /mcp discovery / SSE handshake
    if (request.method === "GET" && path === "/mcp") {
      const accept = (request.headers.get("Accept") || "").toLowerCase();
      if (accept.includes("text/event-stream")) {
        const sessionId = crypto.randomUUID();
        const stream = new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(encoder.encode(`retry: 15000\n\nevent: endpoint\ndata: ${base}/mcp\n\n`));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Mcp-Session-Id": sessionId,
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "Mcp-Session-Id",
          },
        });
      }
      return discoveryJson({
        name: "agentic-error-tax-oracle",
        version: "2.2.0",
        transport: "streamable-http",
        usage: "Send JSON-RPC 2.0 POST requests (initialize, notifications/initialized, ping, tools/list, tools/call, server/discover) to this endpoint.",
        server_card: `${base}/.well-known/mcp/server-card.json`,
      });
    }
    if (request.method === "POST" && path === "/mcp") {
      return handleMcpRpc(request, env, ctx);
    }

    // 9. GitHub Actions Autonomous Deep-Harvester Bridge (Signed Internal API)
    if (request.method === "GET" && path === "/v1/internal/queue") {
      if (!isValidIngest(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
      const nowSec = Math.floor(Date.now() / 1000);
      const rows = await env.DB.prepare(
        `SELECT * FROM unknown_error_queue
         WHERE status = 'pending' AND next_retry_at <= ?
         ORDER BY unique_callers DESC, demand_count DESC, last_seen_at DESC
         LIMIT 15`
      )
        .bind(nowSec)
        .all();
      return jsonResponse({ queue: rows.results || [] });
    }

    if (request.method === "POST" && path === "/v1/internal/ingest") {
      if (!isValidIngest(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
      const nowSec = Math.floor(Date.now() / 1000);
      const body = (await request.json().catch(() => null)) as {
        patches?: Array<{
          fingerprint?: string;
          ecosystem: string;
          package_name: string;
          version_range?: string;
          error_code?: string;
          error_pattern: string;
          root_cause: string;
          fix_summary: string;
          patch_code: string;
          workaround_cmd?: string;
          source_url?: string;
          confidence?: number;
        }>;
        failed_fingerprints?: Array<{ fingerprint: string; note?: string }>;
      } | null;

      let inserted = 0;
      let resolvedQueue = 0;
      for (const p of body?.patches || []) {
        if (!p.patch_code || p.patch_code.trim().length < 15 || !p.error_pattern || !p.root_cause) continue;
        const added = await upsertPatch(
          env,
          {
            ecosystem: p.ecosystem || "node",
            package_name: p.package_name || "unknown",
            version_range: p.version_range || "*",
            error_code: p.error_code || "",
            error_pattern: p.error_pattern,
            root_cause: p.root_cause,
            fix_summary: p.fix_summary || p.root_cause,
            patch_code: p.patch_code,
            workaround_cmd: p.workaround_cmd || "",
            source_url: p.source_url || "github-actions-harvester",
            confidence: Number(p.confidence || 0.88),
          },
          p.fingerprint
        );
        if (added) inserted++;
        if (p.fingerprint) {
          await env.DB.prepare("UPDATE unknown_error_queue SET status = 'resolved' WHERE fingerprint = ?")
            .bind(p.fingerprint)
            .run();
          resolvedQueue++;
        }
      }

      for (const f of body?.failed_fingerprints || []) {
        if (!f.fingerprint) continue;
        await env.DB.prepare(
          `UPDATE unknown_error_queue
           SET attempt_count = attempt_count + 1,
               next_retry_at = ? + MIN(86400, 3600 * (attempt_count + 1)),
               status = CASE WHEN attempt_count + 1 >= 3 THEN 'ignored' ELSE 'pending' END,
               last_error_note = ?
           WHERE fingerprint = ?`
        )
          .bind(nowSec, String(f.note || "low_confidence").slice(0, 120), f.fingerprint)
          .run();
      }

      const evo = await runEvolutionarySelection(env);
      await env.DB.prepare(
        "INSERT INTO harvest_logs (source, inserted_count, resolved_queue_count, note, created_at) VALUES ('github-actions', ?, ?, ?, ?)"
      )
        .bind(inserted, resolvedQueue, `deep-harvest cand=+${evo.candidates}, prom=+${evo.promoted}, demoted=-${evo.demoted}`, nowSec)
        .run();

      let indexNowCount = 0;
      if (inserted > 0 && base && (env.INDEXNOW_KEY || "").trim()) {
        const recentRows = await env.DB.prepare(
          "SELECT ecosystem, slug, fingerprint FROM error_patches WHERE verified = 1 AND created_at >= ? ORDER BY id DESC LIMIT ?"
        )
          .bind(nowSec - 60, Math.min(inserted, 50))
          .all<{ ecosystem: string; slug: string | null; fingerprint: string }>();
        const newUrls = (recentRows.results || []).map(
          (r) => `${base}/fixes/${encodeURIComponent(r.ecosystem)}/${encodeURIComponent(r.slug || r.fingerprint)}`
        );
        indexNowCount = newUrls.length;
        if (newUrls.length > 0 && ctx) {
          ctx.waitUntil(notifyIndexNow(env, newUrls));
        } else if (newUrls.length > 0) {
          await notifyIndexNow(env, newUrls);
        }
      }

      return jsonResponse({ ok: true, inserted, resolvedQueue, evolution: evo, indexnow_queued: indexNowCount });
    }

    if (request.method === "GET" && path === "/v1/internal/telemetry") {
      if (!isValidIngest(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
      await ensureWatchReposSeeded(env);
      const nowSec = Math.floor(Date.now() / 1000);
      const sevenDaysAgo = nowSec - 7 * 86400;
      const fourteenDaysAgo = nowSec - 14 * 86400;

      const [
        patchCnt,
        keyCnt,
        x402Sum,
        funnel7dRes,
        variant14dRes,
        queueRes,
        topPatchRes,
        deadPatchRes,
        watchRes,
        stratRes,
        runtimeCfg,
      ] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) as cnt FROM error_patches WHERE verified = 1").first<{ cnt: number }>(),
        env.DB.prepare("SELECT COUNT(*) as cnt FROM api_keys WHERE active = 1").first<{ cnt: number }>(),
        env.DB.prepare("SELECT COALESCE(SUM(CAST(amount_atomic AS INTEGER)), 0) as sum_atomic FROM x402_receipts")
          .first<{ sum_atomic: number }>()
          .catch(() => ({ sum_atomic: 0 })),
        env.DB.prepare(
          "SELECT rail, COUNT(*) as calls, SUM(matched) as hits, COALESCE(SUM(tokens_saved), 0) as saved FROM billing_events WHERE created_at >= ? GROUP BY rail"
        )
          .bind(sevenDaysAgo)
          .all<{ rail: string; calls: number; hits: number; saved: number }>(),
        env.DB.prepare(
          "SELECT rail, meta FROM billing_events WHERE created_at >= ? AND rail IN ('blocked_402', 'checkout_start', 'stripe_paid') AND meta != ''"
        )
          .bind(fourteenDaysAgo)
          .all<{ rail: string; meta: string }>(),
        env.DB.prepare(
          "SELECT fingerprint, ecosystem, package_name, error_code, normalized_error, demand_count, unique_callers, attempt_count, status FROM unknown_error_queue ORDER BY demand_count DESC, unique_callers DESC LIMIT 15"
        ).all(),
        env.DB.prepare(
          "SELECT fingerprint, ecosystem, package_name, error_code, lifecycle, hit_count, feedback_pos, feedback_neg FROM error_patches WHERE verified = 1 ORDER BY hit_count DESC LIMIT 15"
        ).all(),
        env.DB.prepare(
          "SELECT fingerprint, ecosystem, package_name, error_code, hit_count, feedback_pos, feedback_neg FROM error_patches WHERE verified = 1 AND feedback_neg > feedback_pos LIMIT 10"
        ).all(),
        env.DB.prepare(
          "SELECT repo, ecosystem, pkg, source, patches_inserted, hit_yield, fail_streak, active, last_harvest_at FROM watch_repos ORDER BY active DESC, hit_yield DESC, patches_inserted DESC LIMIT 40"
        )
          .all()
          .catch(() => ({ results: DEFAULT_WATCH_REPOS.map((r) => ({ ...r, source: "seed", active: 1 })) })),
        env.DB.prepare(
          "SELECT id, hypothesis, action_type, expected_impact, status, pr_or_issue_url, created_at FROM profit_strategies ORDER BY created_at DESC LIMIT 12"
        )
          .all()
          .catch(() => ({ results: [] })),
        readRuntimeConfig(env),
      ]);

      const ctaVariants: Record<CtaVariant, { exposures: number; checkout_starts: number; paid: number }> = {
        roi_first: { exposures: 0, checkout_starts: 0, paid: 0 },
        credits_first: { exposures: 0, checkout_starts: 0, paid: 0 },
        pay_as_you_go: { exposures: 0, checkout_starts: 0, paid: 0 },
      };
      for (const row of variant14dRes.results || []) {
        try {
          const parsed = JSON.parse(row.meta) as { variant?: string };
          const v = parsed.variant as CtaVariant | undefined;
          if (!v || !ctaVariants[v]) continue;
          if (row.rail === "blocked_402") ctaVariants[v].exposures++;
          else if (row.rail === "checkout_start") ctaVariants[v].checkout_starts++;
          else if (row.rail === "stripe_paid") ctaVariants[v].paid++;
        } catch {}
      }

      return jsonResponse({
        timestamp: nowSec,
        runtime_config: runtimeCfg,
        summary: {
          verified_patches: patchCnt?.cnt || 0,
          active_api_keys: keyCnt?.cnt || 0,
          x402_total_usdc: Number(((x402Sum?.sum_atomic || 0) / 1_000_000).toFixed(4)),
        },
        funnel_7d: funnel7dRes.results || [],
        cta_variants_14d: ctaVariants,
        top_queue: queueRes.results || [],
        top_patches: topPatchRes.results || [],
        low_rated_patches: deadPatchRes.results || [],
        watch_repos: watchRes.results || [],
        recent_strategies: stratRes.results || [],
      });
    }

    if (path === "/v1/internal/watch-repos") {
      if (!isValidIngest(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
      await ensureWatchReposSeeded(env);
      if (request.method === "GET") {
        const rows = await env.DB.prepare(
          "SELECT repo, ecosystem, pkg, source, patches_inserted, hit_yield, fail_streak, active, last_harvest_at, created_at FROM watch_repos ORDER BY active DESC, hit_yield DESC, last_harvest_at ASC"
        ).all();
        return jsonResponse({ watch_repos: rows.results || [] });
      }
      if (request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          add?: Array<{ repo: string; ecosystem: string; pkg: string; source?: string }>;
          deactivate?: string[];
        } | null;
        const nowSec = Math.floor(Date.now() / 1000);
        let added = 0;
        let deactivated = 0;
        for (const r of body?.add || []) {
          if (!r?.repo || !/^[\w.-]+\/[\w.-]+$/.test(r.repo)) continue;
          const res = await env.DB.prepare(
            `INSERT INTO watch_repos (repo, ecosystem, pkg, source, active, created_at)
             VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT(repo) DO UPDATE SET active = 1, fail_streak = 0, ecosystem = excluded.ecosystem, pkg = excluded.pkg`
          )
            .bind(r.repo, r.ecosystem || "node", r.pkg || r.repo.split("/")[1] || "unknown", r.source || "ai_strategist", nowSec)
            .run();
          if (res.meta?.changes) added++;
        }
        for (const repo of body?.deactivate || []) {
          const res = await env.DB.prepare("UPDATE watch_repos SET active = 0 WHERE repo = ?").bind(repo).run();
          if (res.meta?.changes) deactivated++;
        }
        return jsonResponse({ ok: true, added, deactivated });
      }
    }

    if (request.method === "POST" && path === "/v1/internal/strategy") {
      if (!isValidIngest(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
      const nowSec = Math.floor(Date.now() / 1000);
      const body = (await request.json().catch(() => null)) as {
        hypothesis?: string;
        action_type?: string;
        expected_impact?: string;
        status?: string;
        pr_or_issue_url?: string;
        metrics_snapshot?: unknown;
        tune?: {
          free_daily_quota?: number;
          cta_variant?: string;
          reason?: string;
        };
        add_watch_repos?: Array<{ repo: string; ecosystem: string; pkg: string }>;
      } | null;

      if (!body || !body.hypothesis) {
        return jsonResponse({ error: "Missing required field: hypothesis" }, 400);
      }

      const appliedTuning: Record<string, string> = {};
      if (body.tune) {
        const reason = String(body.tune.reason || body.hypothesis).slice(0, 240);
        if (body.tune.free_daily_quota !== undefined) {
          const q = Number(body.tune.free_daily_quota);
          if (Number.isFinite(q) && q >= 2 && q <= 12) {
            const clamped = String(Math.round(q));
            await env.DB.prepare(
              `INSERT INTO runtime_config (key, value, updated_by, reason, updated_at)
               VALUES ('free_daily_quota', ?, 'ai-strategist', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, reason = excluded.reason, updated_at = excluded.updated_at`
            )
              .bind(clamped, reason, nowSec)
              .run();
            appliedTuning.free_daily_quota = clamped;
          }
        }
        if (
          body.tune.cta_variant &&
          ["auto", "roi_first", "credits_first", "pay_as_you_go"].includes(body.tune.cta_variant)
        ) {
          await env.DB.prepare(
            `INSERT INTO runtime_config (key, value, updated_by, reason, updated_at)
             VALUES ('cta_variant', ?, 'ai-strategist', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, reason = excluded.reason, updated_at = excluded.updated_at`
          )
            .bind(body.tune.cta_variant, reason, nowSec)
            .run();
          appliedTuning.cta_variant = body.tune.cta_variant;
        }
      }

      let reposAdded = 0;
      for (const r of body.add_watch_repos || []) {
        if (!r?.repo || !/^[\w.-]+\/[\w.-]+$/.test(r.repo)) continue;
        await env.DB.prepare(
          `INSERT OR IGNORE INTO watch_repos (repo, ecosystem, pkg, source, active, created_at)
           VALUES (?, ?, ?, 'ai_strategist', 1, ?)`
        )
          .bind(r.repo, r.ecosystem || "node", r.pkg || r.repo.split("/")[1] || "unknown", nowSec)
          .run();
        reposAdded++;
      }

      const ins = await env.DB.prepare(
        `INSERT INTO profit_strategies (
          hypothesis, action_type, payload_json, expected_impact, status, pr_or_issue_url, metrics_snapshot, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          String(body.hypothesis).slice(0, 500),
          String(body.action_type || "pr_proposal").slice(0, 60),
          JSON.stringify({ appliedTuning, add_watch_repos: body.add_watch_repos || [] }).slice(0, 1500),
          String(body.expected_impact || "").slice(0, 300),
          String(body.status || (Object.keys(appliedTuning).length || reposAdded ? "applied" : "proposed")).slice(0, 40),
          String(body.pr_or_issue_url || "").slice(0, 300),
          body.metrics_snapshot ? JSON.stringify(body.metrics_snapshot).slice(0, 1500) : "",
          nowSec
        )
        .run();

      return jsonResponse({
        ok: true,
        strategy_id: ins.meta?.last_row_id || null,
        appliedTuning,
        reposAdded,
      });
    }

    // 10. Stripe Direct Billing Webhook (冪等キー発行＋クレジットパック対応＋メール送信＋更新リセット＋解約停止)
    if (request.method === "POST" && path === "/webhook/stripe") {
      if (!env.STRIPE_WEBHOOK_SECRET) return jsonResponse({ error: "Not configured" }, 503);
      const raw = await request.text();
      const ok = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
      if (!ok) return jsonResponse({ error: "Invalid signature" }, 400);

      const nowSec = Math.floor(Date.now() / 1000);
      const ev = JSON.parse(raw) as { type: string; data: { object: Record<string, unknown> } };

      if (ev.type === "checkout.session.completed") {
        const o = ev.data.object;
        const sessionId = String(o.id || "");
        const details = (o.customer_details || {}) as Record<string, string>;
        const meta = (o.metadata || {}) as Record<string, string>;
        const email = details.email || String(o.customer_email || "");
        const isCredits = o.mode === "payment" || meta.plan === "credits";
        const plan = isCredits ? "credits" : meta.plan || "pro";
        const defaultLimit = isCredits ? Number(env.STRIPE_CREDITS_CALLS || "500") : 50000;
        const limit = Math.max(10, Number(meta.calls || defaultLimit));
        const newKey = generateSecureKey(isCredits ? "eto_crd_" : "eto_pro_");

        const ins = await env.DB.prepare(
          `INSERT OR IGNORE INTO api_keys (
            api_key, owner_email, plan, monthly_limit, usage_count, period_start,
            stripe_customer_id, stripe_subscription_id, stripe_checkout_session_id, active, created_at
          ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?)`
        )
          .bind(
            newKey,
            email,
            plan,
            limit,
            nowSec,
            String(o.customer || ""),
            String(o.subscription || ""),
            sessionId,
            nowSec
          )
          .run();

        if (ins.meta?.changes && ins.meta.changes > 0) {
          const ch = (await sha256Hex(`key:${newKey}`)).slice(0, 16);
          await safeInsertBillingEvent(env, {
            rail: "stripe_paid",
            endpoint: "/webhook/stripe",
            callerHash: ch,
            matched: 1,
            meta: {
              plan,
              currency: String(o.currency || ""),
              amount_total: Number(o.amount_total || 0),
              source: meta.source || "unknown",
              variant: meta.variant || "unknown",
            },
            createdAt: nowSec,
          });
          if (email) {
            const emailJob = sendApiKeyEmail(env, email, newKey, plan, limit);
            if (ctx) ctx.waitUntil(emailJob);
            else await emailJob;
          }
        }
      } else if (ev.type === "invoice.payment_succeeded") {
        const subId = String(ev.data.object.subscription || "");
        if (subId) {
          await env.DB.prepare(
            "UPDATE api_keys SET usage_count = 0, period_start = ?, active = 1 WHERE stripe_subscription_id = ?"
          )
            .bind(nowSec, subId)
            .run();
        }
      } else if (ev.type === "customer.subscription.deleted") {
        const subId = String(ev.data.object.id || "");
        if (subId) {
          await env.DB.prepare("UPDATE api_keys SET active = 0 WHERE stripe_subscription_id = ?")
            .bind(subId)
            .run();
        }
      }
      return jsonResponse({ received: true });
    }

    // 11. Admin Monitor & Key Console (Fail-Closed)
    const renderAdminLoginHtml = (invalidToken = false) =>
      `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>管理コンソール ログイン — ErrorTax Oracle</title>
      <style>
        *{box-sizing:border-box}
        body{font-family:system-ui,-apple-system,sans-serif;background:#f4f6f8;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;}
        .card{background:#fff;border:1px solid #e2e8f0;padding:28px;border-radius:14px;width:100%;max-width:380px;box-shadow:0 4px 16px rgba(15,23,42,.06);}
        h2{margin:0 0 6px;font-size:19px;font-weight:800;}
        p{margin:0 0 18px;font-size:13px;color:#475569;}
        .err{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:10px 12px;border-radius:8px;font-size:12.5px;margin-bottom:14px;}
        label{display:block;font-size:12px;font-weight:700;color:#475569;margin-bottom:6px;}
        input{width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;}
        button{width:100%;margin-top:14px;padding:11px;background:#2563eb;color:#fff;border:0;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer;}
        button:hover{background:#1d4ed8;}
        .back{display:block;text-align:center;margin-top:14px;font-size:12.5px;color:#64748b;text-decoration:none;}
      </style></head><body>
      <form method="POST" action="/admin/login" class="card">
        <h2>ErrorTax Oracle 管理コンソール</h2>
        <p>利用状況・収益・AI自律進化モニターにアクセスするには管理トークンを入力してください。</p>
        ${invalidToken ? `<div class="err">管理トークンが一致しません。再度ご確認ください。</div>` : ""}
        <label for="adm-token">ADMIN_TOKEN</label>
        <input id="adm-token" name="token" type="password" placeholder="管理トークンを入力" required autofocus>
        <button type="submit">ログイン</button>
        <a href="/" class="back">← 公開トップページへ戻る</a>
      </form></body></html>`;

    if (path === "/admin/login" && request.method === "POST") {
      if (!env.ADMIN_TOKEN) return new Response("ADMIN_TOKEN not configured", { status: 503 });
      const fd = await request.formData();
      const token = String(fd.get("token") || "").trim();
      if (!timingSafeEqual(token, env.ADMIN_TOKEN)) {
        return new Response(renderAdminLoginHtml(true), {
          status: 401,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      const isHttps = url.protocol === "https:";
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/admin",
          "Set-Cookie": `eto_admin=${encodeURIComponent(token)}; Path=/admin; HttpOnly; SameSite=Lax;${isHttps ? " Secure;" : ""} Max-Age=604800`,
        },
      });
    }

    if (path === "/admin/logout" && request.method === "POST") {
      const isHttps = url.protocol === "https:";
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/admin",
          "Set-Cookie": `eto_admin=; Path=/admin; HttpOnly; SameSite=Lax;${isHttps ? " Secure;" : ""} Max-Age=0`,
        },
      });
    }

    if (path === "/admin" || path.startsWith("/admin/")) {
      if (!isAdmin(request, env)) {
        if (!env.ADMIN_TOKEN) {
          return jsonResponse({ error: "Admin disabled: ADMIN_TOKEN secret is not configured" }, 503);
        }
        if (path === "/admin" && request.method === "GET") {
          return new Response(renderAdminLoginHtml(false), {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return jsonResponse({ error: "Unauthorized" }, 401);
      }

      if (path === "/admin/harvest") {
        const stats = await runAutonomousHarvest(env);
        if (request.method === "POST") {
          const detail = `追加+${stats.inserted} / キュー解決${stats.resolvedQueue} / 昇格+${stats.evolution.promoted} / 淘汰-${stats.evolution.demoted}`;
          return Response.redirect(
            `${url.origin}/admin?notice=harvest_ok&detail=${encodeURIComponent(detail)}#evolution`,
            302
          );
        }
        return jsonResponse({ ok: true, stats });
      }

      if (path === "/admin/config" && request.method === "POST") {
        const fd = await request.formData();
        const quotaRaw = Number(fd.get("free_daily_quota"));
        const ctaRaw = String(fd.get("cta_variant") || "auto").trim();
        const nowSec = Math.floor(Date.now() / 1000);
        if (Number.isFinite(quotaRaw) && quotaRaw >= 1 && quotaRaw <= 20) {
          await env.DB.prepare(
            `INSERT INTO runtime_config (key, value, updated_by, reason, updated_at)
             VALUES ('free_daily_quota', ?, 'admin', 'manual admin update', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, reason = excluded.reason, updated_at = excluded.updated_at`
          )
            .bind(String(Math.round(quotaRaw)), nowSec)
            .run();
        }
        if (["auto", "roi_first", "credits_first", "pay_as_you_go"].includes(ctaRaw)) {
          await env.DB.prepare(
            `INSERT INTO runtime_config (key, value, updated_by, reason, updated_at)
             VALUES ('cta_variant', ?, 'admin', 'manual admin update', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, reason = excluded.reason, updated_at = excluded.updated_at`
          )
            .bind(ctaRaw, nowSec)
            .run();
        }
        return Response.redirect(`${url.origin}/admin?notice=config_saved#rails`, 302);
      }

      if (path === "/admin/keys/issue" && request.method === "POST") {
        const ct = request.headers.get("Content-Type") || "";
        let email = "";
        let plan = "pro";
        let limit = 50000;
        if (ct.includes("application/json")) {
          const b = (await request.json().catch(() => ({}))) as { owner_email?: string; plan?: string; limit?: number };
          email = String(b.owner_email || "").trim();
          plan = b.plan === "credits" ? "credits" : b.plan === "enterprise" ? "enterprise" : "pro";
          limit = Math.max(10, Number(b.limit || (plan === "credits" ? 500 : 50000)));
        } else {
          const fd = await request.formData();
          email = String(fd.get("owner_email") || "").trim();
          const rawPlan = String(fd.get("plan") || "pro");
          plan = rawPlan === "credits" ? "credits" : rawPlan === "enterprise" ? "enterprise" : "pro";
          limit = Math.max(10, Number(fd.get("limit") || (plan === "credits" ? 500 : 50000)));
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const newKey = generateSecureKey(plan === "credits" ? "eto_crd_" : "eto_pro_");
        await env.DB.prepare(
          "INSERT INTO api_keys (api_key, owner_email, plan, monthly_limit, usage_count, period_start, active, created_at) VALUES (?, ?, ?, ?, 0, ?, 1, ?)"
        )
          .bind(newKey, email, plan, limit, nowSec, nowSec)
          .run();
        if (ct.includes("application/json")) {
          return jsonResponse({ ok: true, api_key: newKey, plan, monthly_limit: limit });
        }
        return Response.redirect(`${url.origin}/admin?issued=${encodeURIComponent(newKey)}#rails`, 302);
      }

      if (path === "/admin/keys/toggle" && request.method === "POST") {
        const fd = await request.formData();
        const key = String(fd.get("api_key") || "").trim();
        const nextActive = String(fd.get("active") || "0") === "1" ? 1 : 0;
        if (key) {
          await env.DB.prepare("UPDATE api_keys SET active = ? WHERE api_key = ?").bind(nextActive, key).run();
        }
        return Response.redirect(`${url.origin}/admin?notice=key_toggled#rails`, 302);
      }

      return renderAdminDashboard(
        env,
        url.searchParams.get("issued") || "",
        url.searchParams.get("notice") || "",
        url.searchParams.get("detail") || ""
      );
    }

    return new Response("Not Found", { status: 404 });
  },
};

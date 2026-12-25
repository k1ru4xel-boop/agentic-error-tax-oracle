import { runAutonomousHarvest, runEvolutionarySelection, upsertPatch } from "./harvester";
import { handleMcpRpc } from "./mcp";
import { renderLlmsTxt, renderOpenApiSpec } from "./openapi";
import {
  renderAdminDashboard,
  renderCheckoutSuccessPage,
  renderFixDetailPage,
  renderLandingPage,
  renderSitemapXml,
} from "./pages";
import {
  authenticateRequest,
  buildPaymentRequiredResponse,
  buildQuotaChargeStatement,
  recordExplicitFeedback,
  resolveErrorCore,
} from "./resolver";
import { executePromotedTool } from "./tools";
import { Env } from "./types";
import {
  generateSecureKey,
  jsonResponse,
  parseCookies,
  timingSafeEqual,
  verifyStripeSignature,
} from "./utils";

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

async function sendApiKeyEmail(env: Env, toEmail: string, apiKey: string): Promise<void> {
  if (!env.RESEND_API_KEY || !toEmail) return;
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const from = env.MAIL_FROM || "ErrorTax Oracle <noreply@errortax-oracle.local>";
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
        subject: `Your ${env.ORACLE_NAME || "ErrorTax Oracle"} Pro API Key`,
        text: [
          `Thank you for subscribing to ${env.ORACLE_NAME || "ErrorTax Oracle"} Pro!`,
          ``,
          `Your API Key: ${apiKey}`,
          `Monthly Quota: 50,000 resolutions / 30 days (auto-resets every cycle)`,
          ``,
          `REST usage: header "X-API-Key: ${apiKey}" on POST ${baseUrl}/v1/resolve or ${baseUrl}/v1/tools/execute`,
          `MCP endpoint: ${baseUrl}/mcp (with header "X-API-Key: ${apiKey}")`,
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
            "Content-Type, Authorization, X-API-Key, X-RapidAPI-Proxy-Secret, X-RapidAPI-User, X-Apify-Secret, X-PAYMENT, X-Admin-Token, X-Ingest-Secret",
        },
      });
    }

    // 1. Public Discovery + Programmatic SEO
    if (request.method === "GET" && path === "/") return renderLandingPage(env);
    if (request.method === "GET" && path === "/sitemap.xml") return renderSitemapXml(env);
    if (request.method === "GET" && path === "/openapi.json") return renderOpenApiSpec(env);
    if (request.method === "GET" && path === "/llms.txt") return renderLlmsTxt(env);
    if (request.method === "GET" && path === "/.well-known/mcp.json") {
      const base = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
      return jsonResponse({
        name: "agentic-error-tax-oracle",
        version: "2.0.0",
        endpoint: `${base}/mcp`,
        transport: "json-rpc-2.0-http",
        openapi: `${base}/openapi.json`,
        sitemap: `${base}/sitemap.xml`,
      });
    }

    if (request.method === "GET" && path.startsWith("/fixes/")) {
      const parts = path.slice("/fixes/".length).split("/").filter(Boolean);
      if (parts.length === 2) {
        return renderFixDetailPage(env, decodeURIComponent(parts[0]), decodeURIComponent(parts[1]));
      }
      return new Response("Not Found", { status: 404 });
    }

    // Stripe Checkout 完了直後のAPIキー即時表示画面
    if (request.method === "GET" && path === "/v1/checkout/success") {
      return renderCheckoutSuccessPage(env, url.searchParams.get("session_id") || "");
    }

    // 2. Public Telemetry Stats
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

    // 3. Core Monetized Endpoint: POST /v1/resolve (No-Cure-No-Pay)
    if (request.method === "POST" && path === "/v1/resolve") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await env.DB.prepare(
          "INSERT INTO billing_events (rail, endpoint, caller_hash, matched, tokens_saved, created_at) VALUES ('blocked_402', '/v1/resolve', ?, 0, 0, ?)"
        )
          .bind(auth.callerHash, Math.floor(Date.now() / 1000))
          .run();
        return buildPaymentRequiredResponse(env, auth.paymentError);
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

      const chargedFree = result.status === "resolved";
      const remainingAfter =
        auth.remainingFree !== undefined
          ? Math.max(0, auth.remainingFree - (chargedFree ? 1 : 0))
          : undefined;

      return jsonResponse(result, 200, {
        "X-Billing-Rail": auth.rail,
        ...(remainingAfter !== undefined ? { "X-Free-Remaining": String(remainingAfter) } : {}),
      });
    }

    // 4. Promoted Deterministic Japanese M2M Execution Tools: POST /v1/tools/execute
    if (request.method === "POST" && path === "/v1/tools/execute") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await env.DB.prepare(
          "INSERT INTO billing_events (rail, endpoint, caller_hash, matched, tokens_saved, created_at) VALUES ('blocked_402', '/v1/tools/execute', ?, 0, 0, ?)"
        )
          .bind(auth.callerHash, Math.floor(Date.now() / 1000))
          .run();
        return buildPaymentRequiredResponse(env, auth.paymentError);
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

      const remainingAfter =
        auth.remainingFree !== undefined
          ? Math.max(0, auth.remainingFree - (execRes.ok ? 1 : 0))
          : undefined;

      return jsonResponse(execRes.body, execRes.status, {
        "X-Billing-Rail": auth.rail,
        ...(remainingAfter !== undefined ? { "X-Free-Remaining": String(remainingAfter) } : {}),
      });
    }

    // 5. Explicit Resolution Feedback Endpoint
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

    // 6. Verified Patch Search Endpoint (有料レールのみ完全パッチ返却・無料はサマリのみ)
    if (request.method === "GET" && path === "/v1/patches") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await env.DB.prepare(
          "INSERT INTO billing_events (rail, endpoint, caller_hash, matched, tokens_saved, created_at) VALUES ('blocked_402', '/v1/patches', ?, 0, 0, ?)"
        )
          .bind(auth.callerHash, Math.floor(Date.now() / 1000))
          .run();
        return buildPaymentRequiredResponse(env, auth.paymentError);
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

      const nowSec = Math.floor(Date.now() / 1000);
      const stmts: D1PreparedStatement[] = [
        env.DB.prepare(
          "INSERT INTO billing_events (rail, endpoint, caller_hash, matched, tokens_saved, created_at) VALUES (?, '/v1/patches', ?, 1, 1000, ?)"
        ).bind(auth.rail, auth.callerHash, nowSec),
      ];
      const chargeStmt = buildQuotaChargeStatement(env, auth, true);
      if (chargeStmt) stmts.push(chargeStmt);
      await env.DB.batch(stmts);

      return jsonResponse({
        billing_rail: auth.rail,
        ...(isPaid ? {} : { notice: "Free tier returns patch summaries only (max 5). Upgrade for full patch_code." }),
        patches: rows.results || [],
      });
    }

    // 7. Native AI Agent Endpoint: POST /mcp (Model Context Protocol JSON-RPC 2.0)
    if (request.method === "POST" && path === "/mcp") {
      return handleMcpRpc(request, env, ctx);
    }

    // 8. GitHub Actions Autonomous Deep-Harvester Bridge (Signed Internal API)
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

      return jsonResponse({ ok: true, inserted, resolvedQueue, evolution: evo });
    }

    // 9. Stripe Direct Billing Webhook (冪等キー発行＋メール送信＋更新リセット＋解約停止)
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
        const email = details.email || String(o.customer_email || "");
        const newKey = generateSecureKey("eto_pro_");

        const ins = await env.DB.prepare(
          `INSERT OR IGNORE INTO api_keys (
            api_key, owner_email, plan, monthly_limit, usage_count, period_start,
            stripe_customer_id, stripe_subscription_id, stripe_checkout_session_id, active, created_at
          ) VALUES (?, ?, 'pro', 50000, 0, ?, ?, ?, ?, 1, ?)`
        )
          .bind(
            newKey,
            email,
            nowSec,
            String(o.customer || ""),
            String(o.subscription || ""),
            sessionId,
            nowSec
          )
          .run();

        if (ins.meta?.changes && ins.meta.changes > 0 && email) {
          const emailJob = sendApiKeyEmail(env, email, newKey);
          if (ctx) ctx.waitUntil(emailJob);
          else await emailJob;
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

    // 10. Admin Monitor (Fail-Closed)
    if (path === "/admin/login" && request.method === "POST") {
      if (!env.ADMIN_TOKEN) return new Response("ADMIN_TOKEN not configured", { status: 503 });
      const fd = await request.formData();
      const token = String(fd.get("token") || "").trim();
      if (!timingSafeEqual(token, env.ADMIN_TOKEN)) {
        return new Response("Invalid token", { status: 401 });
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

    if (path === "/admin" || path.startsWith("/admin/")) {
      if (!isAdmin(request, env)) {
        if (!env.ADMIN_TOKEN) {
          return jsonResponse({ error: "Admin disabled: ADMIN_TOKEN secret is not configured" }, 503);
        }
        if (path === "/admin" && request.method === "GET") {
          return new Response(
            `<!doctype html><html lang="ja"><meta charset="utf-8"><body style="font-family:system-ui;background:#020617;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;">
            <form method="POST" action="/admin/login" style="background:#0f172a;padding:24px;border-radius:10px;width:320px;">
              <h2 style="margin-top:0;">Oracle Admin</h2>
              <input name="token" type="password" placeholder="ADMIN_TOKEN" required style="width:100%;padding:10px;box-sizing:border-box;">
              <button style="width:100%;margin-top:10px;padding:10px;background:#2563eb;color:#fff;border:0;border-radius:6px;font-weight:700;">Login</button>
            </form></body></html>`,
            { headers: { "Content-Type": "text/html; charset=utf-8" } }
          );
        }
        return jsonResponse({ error: "Unauthorized" }, 401);
      }

      if (path === "/admin/harvest") {
        const stats = await runAutonomousHarvest(env);
        if (request.method === "POST") return Response.redirect(`${url.origin}/admin`, 302);
        return jsonResponse({ ok: true, stats });
      }
      return renderAdminDashboard(env);
    }

    return new Response("Not Found", { status: 404 });
  },
};

import { Env } from "./types";
import {
  authenticateRequest,
  buildPaymentRequiredResponse,
  resolveErrorCore,
} from "./resolver";
import { runAutonomousHarvest, upsertPatch } from "./harvester";
import { handleMcpRpc } from "./mcp";
import { renderLlmsTxt, renderOpenApiSpec } from "./openapi";
import { renderAdminDashboard, renderLandingPage } from "./pages";
import {
  generateSecureKey,
  jsonResponse,
  parseCookies,
  timingSafeEqual,
  verifyStripeSignature,
} from "./utils";

function isAdmin(request: Request, env: Env): boolean {
  if (!env.ADMIN_TOKEN) return true;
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

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runAutonomousHarvest(env));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-API-Key, X-RapidAPI-Proxy-Secret, X-Apify-Secret, X-PAYMENT, X-Admin-Token, X-Ingest-Secret",
        },
      });
    }

    // 1. Public Discovery (Human + Machine + RapidAPI 1-Click Spec)
    if (request.method === "GET" && path === "/") return renderLandingPage(env);
    if (request.method === "GET" && path === "/openapi.json") return renderOpenApiSpec(env);
    if (request.method === "GET" && path === "/llms.txt") return renderLlmsTxt(env);
    if (request.method === "GET" && path === "/.well-known/mcp.json") {
      const base = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
      return jsonResponse({
        name: "agentic-error-tax-oracle",
        endpoint: `${base}/mcp`,
        transport: "json-rpc-2.0-http",
        openapi: `${base}/openapi.json`,
      });
    }

    // 2. Public Telemetry Stats
    if (request.method === "GET" && path === "/v1/stats") {
      const [p, b] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) as verified_patches FROM error_patches WHERE verified = 1").first(),
        env.DB.prepare(
          "SELECT COUNT(*) as total_queries, COALESCE(SUM(matched), 0) as total_resolved, COALESCE(SUM(tokens_saved), 0) as total_tokens_saved FROM billing_events"
        ).first(),
      ]);
      return jsonResponse({ ...p, ...b });
    }

    // 3. Core Monetized Endpoint: POST /v1/resolve (REST for RapidAPI / Apify / Direct / x402)
    if (request.method === "POST" && path === "/v1/resolve") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) {
        await env.DB.prepare(
          "INSERT INTO billing_events (rail, endpoint, matched, tokens_saved, created_at) VALUES ('blocked_402', '/v1/resolve', 0, 0, ?)"
        )
          .bind(Math.floor(Date.now() / 1000))
          .run();
        return buildPaymentRequiredResponse(env);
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
        auth.rail,
        "/v1/resolve"
      );

      return jsonResponse(result, 200, {
        "X-Billing-Rail": auth.rail,
        ...(auth.remainingFree !== undefined ? { "X-Free-Remaining": String(auth.remainingFree) } : {}),
      });
    }

    // 4. Verified Patch Search Endpoint (RapidAPI / Direct)
    if (request.method === "GET" && path === "/v1/patches") {
      const auth = await authenticateRequest(request, env);
      if (!auth.allowed) return buildPaymentRequiredResponse(env);

      const pkg = (url.searchParams.get("package_name") || "").toLowerCase();
      const eco = (url.searchParams.get("ecosystem") || "").toLowerCase();
      let sql =
        "SELECT ecosystem, package_name, version_range, error_code, error_pattern, root_cause, fix_summary, patch_code, workaround_cmd, confidence, source_url FROM error_patches WHERE verified = 1";
      const binds: unknown[] = [];
      if (pkg) {
        sql += " AND lower(package_name) LIKE ?";
        binds.push(`%${pkg}%`);
      }
      if (eco) {
        sql += " AND lower(ecosystem) = ?";
        binds.push(eco);
      }
      sql += " ORDER BY hit_count DESC LIMIT 30";
      const rows = await env.DB.prepare(sql).bind(...binds).all();
      return jsonResponse({ billing_rail: auth.rail, patches: rows.results || [] });
    }

    // 5. Native AI Agent Endpoint: POST /mcp (Model Context Protocol JSON-RPC 2.0)
    if (request.method === "POST" && path === "/mcp") {
      return handleMcpRpc(request, env);
    }

    // 6. GitHub Actions Autonomous Deep-Harvester Bridge (Signed Internal API)
    if (request.method === "GET" && path === "/v1/internal/queue") {
      if (!isValidIngest(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
      const rows = await env.DB.prepare(
        "SELECT * FROM unknown_error_queue WHERE status = 'pending' ORDER BY demand_count DESC LIMIT 15"
      ).all();
      return jsonResponse({ queue: rows.results || [] });
    }

    if (request.method === "POST" && path === "/v1/internal/ingest") {
      if (!isValidIngest(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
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
      } | null;

      let inserted = 0;
      let resolvedQueue = 0;
      for (const p of body?.patches || []) {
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

      await env.DB.prepare(
        "INSERT INTO harvest_logs (source, inserted_count, resolved_queue_count, note, created_at) VALUES ('github-actions', ?, ?, 'deep-harvest ingest', ?)"
      )
        .bind(inserted, resolvedQueue, Math.floor(Date.now() / 1000))
        .run();

      return jsonResponse({ ok: true, inserted, resolvedQueue });
    }

    // 7. Stripe Direct Billing Webhook (Zero-Touch API Key Provisioning)
    if (request.method === "POST" && path === "/webhook/stripe") {
      if (!env.STRIPE_WEBHOOK_SECRET) return jsonResponse({ error: "Not configured" }, 503);
      const raw = await request.text();
      const ok = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
      if (!ok) return jsonResponse({ error: "Invalid signature" }, 400);

      const ev = JSON.parse(raw) as { type: string; data: { object: Record<string, unknown> } };
      if (ev.type === "checkout.session.completed") {
        const o = ev.data.object;
        const details = (o.customer_details || {}) as Record<string, string>;
        const newKey = generateSecureKey("eto_pro_");
        await env.DB.prepare(
          `INSERT INTO api_keys (api_key, owner_email, plan, monthly_limit, stripe_customer_id, stripe_subscription_id, active, created_at)
           VALUES (?, ?, 'pro', 50000, ?, ?, 1, ?)`
        )
          .bind(
            newKey,
            details.email || String(o.customer_email || ""),
            String(o.customer || ""),
            String(o.subscription || ""),
            Math.floor(Date.now() / 1000)
          )
          .run();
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

    // 8. Admin Monitor
    if (path === "/admin/login" && request.method === "POST") {
      const fd = await request.formData();
      const token = String(fd.get("token") || "").trim();
      if (env.ADMIN_TOKEN && !timingSafeEqual(token, env.ADMIN_TOKEN)) {
        return new Response("Invalid token", { status: 401 });
      }
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/admin",
          "Set-Cookie": `eto_admin=${encodeURIComponent(token)}; Path=/admin; HttpOnly; SameSite=Lax; Secure; Max-Age=604800`,
        },
      });
    }

    if (path === "/admin" || path.startsWith("/admin/")) {
      if (!isAdmin(request, env)) {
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

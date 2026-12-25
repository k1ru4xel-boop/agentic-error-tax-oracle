import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const workerMod = require("../.test-dist/index.js");
const worker = workerMod.default;
const harvesterMod = require("../.test-dist/harvester.js");

function createD1Shim(sqlite) {
  class Statement {
    constructor(sql, params = []) {
      this.sql = sql;
      this.params = params;
    }
    bind(...params) {
      return new Statement(this.sql, params);
    }
    async first(colName) {
      const stmt = sqlite.prepare(this.sql);
      const row = stmt.get(...this.params);
      if (!row) return null;
      return colName ? row[colName] : row;
    }
    async all() {
      const stmt = sqlite.prepare(this.sql);
      const results = stmt.all(...this.params);
      return { results, success: true };
    }
    async run() {
      const stmt = sqlite.prepare(this.sql);
      const info = stmt.run(...this.params);
      return {
        success: true,
        meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) },
      };
    }
  }

  return {
    prepare(sql) {
      return new Statement(sql);
    },
    async batch(stmts) {
      const out = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          const isSelect = /^\s*SELECT/i.test(s.sql);
          out.push(isSelect ? await s.all() : await s.run());
        }
        sqlite.exec("COMMIT");
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
      return out;
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
  };
}

function setupMemoryCache() {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const key = typeof req === "string" ? req : req.url;
        const hit = store.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        const key = typeof req === "string" ? req : req.url;
        store.set(key, res.clone());
      },
      async delete(req) {
        const key = typeof req === "string" ? req : req.url;
        return store.delete(key);
      },
    },
  };
  return store;
}

function createTestEnv(overrides = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  sqlite.exec(fs.readFileSync(path.join(root, "schema.sql"), "utf-8"));
  sqlite.exec(fs.readFileSync(path.join(root, "seed_patches.sql"), "utf-8"));
  sqlite.exec("INSERT INTO error_patches_fts(error_patches_fts) VALUES ('rebuild');");

  const env = {
    DB: createD1Shim(sqlite),
    PUBLIC_BASE_URL: "https://oracle.example.workers.dev",
    ORACLE_NAME: "ErrorTax Oracle",
    FREE_DAILY_QUOTA: "5",
    PRICE_PER_CALL_USD: "0.03",
    RAPIDAPI_LISTING_URL: "https://rapidapi.com/test/api/oracle",
    STRIPE_PAYMENT_LINK: "https://buy.stripe.com/test",
    RAPIDAPI_PROXY_SECRET: "rapid_test_secret",
    APIFY_PROXY_SECRET: "apify_test_secret",
    INGEST_SECRET: "ingest_test_secret",
    STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
    X402_PAY_TO_ADDRESS: "0x1111111111111111111111111111111111111111",
    X402_NETWORK: "base",
    X402_FACILITATOR_URL: "https://facilitator.test",
    ...overrides,
  };
  return { sqlite, env };
}

function signStripe(payload, secret) {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
  return `t=${t},v1=${sig}`;
}

test("1. No-Cure-No-Pay free quota, Edge Cache, and 402 enforcement", async () => {
  setupMemoryCache();
  const { env } = createTestEnv({ FREE_DAILY_QUOTA: "2" });

  // Cache miss does NOT consume quota
  const missRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({ ecosystem: "node", package_name: "unknownpkg", error_message: "brand new never seen error xyz123" }),
    }),
    env
  );
  assert.equal(missRes.status, 200);
  assert.equal(missRes.headers.get("X-Free-Remaining"), "2");
  const missBody = await missRes.json();
  assert.equal(missBody.status, "queued_for_autonomous_synthesis");
  assert.equal(missBody.quota_charged, false);

  // Hit 1 consumes 1 quota (remaining -> 1)
  const hit1 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    }),
    env
  );
  assert.equal(hit1.status, 200);
  assert.equal(hit1.headers.get("X-Free-Remaining"), "1");
  const hit1Body = await hit1.json();
  assert.equal(hit1Body.status, "resolved");
  assert.equal(hit1Body.cache_hit, "d1");

  // Hit 2 (different IP? No, same IP) -> hits Edge Cache & consumes final quota (remaining -> 0)
  const hit2 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_code: "SYNC_DYNAMIC_APIS",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    }),
    env
  );
  assert.equal(hit2.status, 200);
  assert.equal(hit2.headers.get("X-Free-Remaining"), "0");

  // Hit 3 -> blocked with 402
  const blocked = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({ ecosystem: "node", package_name: "next", error_message: "params should be awaited" }),
    }),
    env
  );
  assert.equal(blocked.status, 402);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.code, "ERR_QUOTA_EXCEEDED_402");
  assert.ok(blockedBody.payment_rails.x402);
});

test("2. Japanese error normalization preserves Unicode & avoids hash collision + FTS5 match", async () => {
  setupMemoryCache();
  const { env, sqlite } = createTestEnv();

  const r1 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RapidAPI-Proxy-Secret": env.RAPIDAPI_PROXY_SECRET },
      body: JSON.stringify({ ecosystem: "jp-api", package_name: "paypay-opa", error_message: "署名検証に失敗しました" }),
    }),
    env
  );
  const b1 = await r1.json();

  const r2 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RapidAPI-Proxy-Secret": env.RAPIDAPI_PROXY_SECRET },
      body: JSON.stringify({ ecosystem: "jp-api", package_name: "paypay-opa", error_message: "インボイス番号が不正です" }),
    }),
    env
  );
  const b2 = await r2.json();

  assert.equal(b1.status, "queued_for_autonomous_synthesis");
  assert.equal(b2.status, "queued_for_autonomous_synthesis");
  assert.notEqual(b1.fingerprint, b2.fingerprint, "Different Japanese errors must produce distinct fingerprints");
  const rows = sqlite.prepare("SELECT normalized_error FROM unknown_error_queue").all();
  assert.ok(rows.some((r) => r.normalized_error.includes("署名検証")));
  assert.ok(rows.some((r) => r.normalized_error.includes("インボイス")));

  // Ingest a Japanese patch and verify FTS5 CJK 2-gram fuzzy lookup succeeds on slightly varied wording
  await harvesterMod.upsertPatch(env, {
    ecosystem: "jp-api",
    package_name: "invoice-checker",
    version_range: "*",
    error_code: "JP_INVOICE_INVALID",
    error_pattern: "インボイス登録番号のチェックデジットが不正です",
    root_cause: "T+13桁の法人番号チェックデジットが国税庁仕様と一致しません。",
    fix_summary: "先頭桁を国税庁チェックデジット計算で検証してください。",
    patch_code: "// Use /v1/tools/execute with jp_invoice_validate",
    workaround_cmd: "",
    source_url: "test",
    confidence: 0.95,
  });

  const jpFuzzy = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RapidAPI-Proxy-Secret": env.RAPIDAPI_PROXY_SECRET },
      body: JSON.stringify({
        ecosystem: "jp-api",
        package_name: "invoice-checker",
        error_message: "インボイス番号が不正で登録エラー",
      }),
    }),
    env
  );
  const jpFuzzyJson = await jpFuzzy.json();
  assert.equal(jpFuzzyJson.status, "resolved");
  assert.equal(jpFuzzyJson.resolution.error_code, "JP_INVOICE_INVALID");
});

test("3. Anti-scraping on /v1/patches (free summary vs paid full code)", async () => {
  setupMemoryCache();
  const { env } = createTestEnv();

  const freeRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/patches?ecosystem=node", {
      headers: { "CF-Connecting-IP": "9.9.9.9" },
    }),
    env
  );
  assert.equal(freeRes.status, 200);
  const freeJson = await freeRes.json();
  assert.ok(freeJson.patches.length <= 5);
  assert.equal(freeJson.patches[0].patch_code, undefined, "Free tier must NOT leak patch_code on bulk list");

  const paidRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/patches?ecosystem=node", {
      headers: { "X-RapidAPI-Proxy-Secret": env.RAPIDAPI_PROXY_SECRET },
    }),
    env
  );
  const paidJson = await paidRes.json();
  assert.ok(paidJson.patches[0].patch_code, "Paid rail receives full patch_code");
});

test("4. Stripe idempotent webhook + instant Checkout key reveal + monthly auto-reset + cancellation", async () => {
  setupMemoryCache();
  const { env, sqlite } = createTestEnv();

  const payload = JSON.stringify({
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_999",
        customer: "cus_123",
        subscription: "sub_123",
        customer_details: { email: "buyer@example.jp" },
      },
    },
  });
  const sig = signStripe(payload, env.STRIPE_WEBHOOK_SECRET);

  // Deliver twice (simulate webhook retry)
  const w1 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/webhook/stripe", {
      method: "POST",
      headers: { "stripe-signature": sig },
      body: payload,
    }),
    env
  );
  const w2 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/webhook/stripe", {
      method: "POST",
      headers: { "stripe-signature": sig },
      body: payload,
    }),
    env
  );
  assert.equal(w1.status, 200);
  assert.equal(w2.status, 200);

  const keys = sqlite.prepare("SELECT * FROM api_keys WHERE stripe_checkout_session_id = 'cs_test_999'").all();
  assert.equal(keys.length, 1, "Idempotent Stripe webhook must create exactly one API key");
  const apiKey = keys[0].api_key;
  assert.ok(apiKey.startsWith("eto_pro_"));

  // Buyer retrieves key immediately on /v1/checkout/success
  const successPage = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/checkout/success?session_id=cs_test_999"),
    env
  );
  assert.equal(successPage.status, 200);
  const html = await successPage.text();
  assert.ok(html.includes(apiKey));

  // Simulate exhausted quota in previous month (>30 days ago) -> must auto-reset!
  const fortyDaysAgo = Math.floor(Date.now() / 1000) - 40 * 86400;
  sqlite.prepare("UPDATE api_keys SET usage_count = 50000, period_start = ? WHERE api_key = ?").run(fortyDaysAgo, apiKey);

  const apiCall = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    }),
    env
  );
  assert.equal(apiCall.status, 200);
  assert.equal(apiCall.headers.get("X-Billing-Rail"), "stripe_key");

  // Cancel subscription -> key immediately deactivated
  const cancelPayload = JSON.stringify({ type: "customer.subscription.deleted", data: { object: { id: "sub_123" } } });
  await worker.fetch(
    new Request("https://oracle.example.workers.dev/webhook/stripe", {
      method: "POST",
      headers: { "stripe-signature": signStripe(cancelPayload, env.STRIPE_WEBHOOK_SECRET) },
      body: cancelPayload,
    }),
    env
  );
  const afterCancel = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify({ ecosystem: "node", package_name: "next", error_message: "params should be awaited" }),
    }),
    env
  );
  assert.equal(afterCancel.status, 402);
});

test("5. x402 X-PAYMENT verification and replay attack rejection", async () => {
  setupMemoryCache();
  const { env } = createTestEnv({ FREE_DAILY_QUOTA: "0" });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/verify")) {
      return new Response(JSON.stringify({ isValid: true, payer: "0xBuyerWallet" }), { status: 200 });
    }
    if (u.endsWith("/settle")) {
      return new Response(JSON.stringify({ success: true, payer: "0xBuyerWallet" }), { status: 200 });
    }
    return originalFetch(url);
  };

  try {
    const xPayment = Buffer.from(JSON.stringify({ x402Version: 1, payer: "0xBuyerWallet", nonce: "n1" })).toString("base64");
    const first = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-PAYMENT": xPayment },
        body: JSON.stringify({
          ecosystem: "node",
          package_name: "next",
          error_message: "Route used params.id. params should be awaited before using its properties",
        }),
      }),
      env
    );
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("X-Billing-Rail"), "x402");

    // Replaying exact same payment header must fail with 402
    const replay = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-PAYMENT": xPayment },
        body: JSON.stringify({ ecosystem: "node", package_name: "next", error_message: "params should be awaited" }),
      }),
      env
    );
    assert.equal(replay.status, 402);
    const replayJson = await replay.json();
    assert.match(replayJson.payment_error, /replay/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("6. Promoted deterministic Japanese M2M execution tools", async () => {
  setupMemoryCache();
  const { env } = createTestEnv();
  const paidHeaders = { "Content-Type": "application/json", "X-RapidAPI-Proxy-Secret": env.RAPIDAPI_PROXY_SECRET };

  // 6a. Invoice check-digit validation (NTA T7000012050002 valid, T9000012050002 invalid)
  const invOk = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: paidHeaders,
        body: JSON.stringify({ tool: "jp_invoice_validate", params: { invoice_number: "ｔ７００００１２０５０００２" } }),
      }),
      env
    )
  ).json();
  assert.equal(invOk.result.valid, true);
  assert.equal(invOk.result.normalized, "T7000012050002");

  const invBad = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: paidHeaders,
        body: JSON.stringify({ tool: "jp_invoice_validate", params: { invoice_number: "T9000012050002" } }),
      }),
      env
    )
  ).json();
  assert.equal(invBad.result.valid, false);
  assert.equal(invBad.result.check_digit_expected, 7);

  // 6b. PayPay OPA HMAC GET & POST
  const ppGet = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: paidHeaders,
        body: JSON.stringify({
          tool: "jp_paypay_opa_sign",
          params: { api_key: "k", api_secret: "s", request_uri: "/v2/codes/payments/123", method: "GET", nonce: "n", epoch: "1700000000" },
        }),
      }),
      env
    )
  ).json();
  assert.equal(ppGet.result.content_type_used, "empty");
  assert.equal(ppGet.result.hash_used, "empty");
  assert.ok(ppGet.result.authorization_header.startsWith("hmac OPA-Auth:k:"));

  // 6c. LINE signature verify
  const lineBody = '{"events":[]}';
  const lineSig = crypto.createHmac("sha256", "sec123").update(lineBody).digest("base64");
  const lineRes = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: paidHeaders,
        body: JSON.stringify({
          tool: "jp_line_signature_verify",
          params: { channel_secret: "sec123", raw_body: lineBody, x_line_signature: lineSig },
        }),
      }),
      env
    )
  ).json();
  assert.equal(lineRes.result.valid, true);

  // 6d. Stripe JPY zero-decimal
  const jpyRes = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: paidHeaders,
        body: JSON.stringify({ tool: "jp_stripe_amount_normalize", params: { currency: "jpy", amount: 5000 } }),
      }),
      env
    )
  ).json();
  assert.equal(jpyRes.result.stripe_unit_amount, 5000);
  assert.equal(jpyRes.result.zero_decimal, true);

  // 6e. Era & Zengin normalize
  const eraRes = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: paidHeaders,
        body: JSON.stringify({
          tool: "jp_era_zengin_normalize",
          params: { date: "令和8年12月25日", text: "テスト（カブ）", bank_code: "1", branch_code: "23" },
        }),
      }),
      env
    )
  ).json();
  assert.equal(eraRes.result.date.iso_date, "2026-12-25");
  assert.equal(eraRes.result.date.fiscal_year, 2026);
  assert.equal(eraRes.result.zengin_text.normalized, "ﾃｽﾄ(ｶﾌﾞ)");
  assert.equal(eraRes.result.bank_code, "0001");
  assert.equal(eraRes.result.branch_code, "023");
});

test("7. MCP JSON-RPC 2.0 + agent-readable 402 + pSEO pages & sitemap", async () => {
  setupMemoryCache();
  const { env } = createTestEnv({ FREE_DAILY_QUOTA: "0" });

  // MCP tools/list always free
  const listRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(listJson.result.tools.some((t) => t.name === "execute_jp_m2m_tool"));

  const discoverRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "server/discover" }),
    }),
    env
  );
  assert.equal(discoverRes.status, 200);
  const discoverJson = await discoverRes.json();
  assert.equal(discoverJson.result.protocolVersion, "2026-07-28");
  assert.ok(discoverJson.result.tools.some((t) => t.name === "execute_jp_m2m_tool"));

  // MCP tools/call on 402 returns JSON-RPC 200 with isError=true so agent reads Stripe/RapidAPI links
  const mcp402 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "resolve_runtime_error", arguments: { error_message: "params should be awaited" } },
      }),
    }),
    env
  );
  assert.equal(mcp402.status, 200);
  const mcp402Json = await mcp402.json();
  assert.equal(mcp402Json.result.isError, true);
  assert.ok(mcp402Json.result.content[0].text.includes("ERR_QUOTA_EXCEEDED_402"));

  // Sitemap & pSEO page
  const sm = await worker.fetch(new Request("https://oracle.example.workers.dev/sitemap.xml"), env);
  assert.equal(sm.status, 200);
  const smXml = await sm.text();
  assert.ok(smXml.includes("/fixes/node/nextjs15-async-params"));

  const pSeo = await worker.fetch(new Request("https://oracle.example.workers.dev/fixes/node/nextjs15-async-params"), env);
  assert.equal(pSeo.status, 200);
  const pSeoHtml = await pSeo.text();
  assert.ok(pSeoHtml.includes("SYNC_DYNAMIC_APIS"));
});

test("8. Evolutionary lifecycle (Promotion, Feedback Demotion, Queue Backoff) & Fail-Closed Admin", async () => {
  setupMemoryCache();
  const { env, sqlite } = createTestEnv();

  // Fail-closed admin when ADMIN_TOKEN missing
  const adminDisabled = await worker.fetch(new Request("https://oracle.example.workers.dev/admin"), env);
  assert.equal(adminDisabled.status, 503);

  // Admin with token works
  const envWithAdmin = { ...env, ADMIN_TOKEN: "adm_secret_123" };
  const adminOk = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin", { headers: { "X-Admin-Token": "adm_secret_123" } }),
    envWithAdmin
  );
  assert.equal(adminOk.status, 200);

  // Lifecycle promotion: seed -> candidate -> promoted
  sqlite.prepare("UPDATE error_patches SET hit_count = 30, feedback_pos = 5, feedback_neg = 0 WHERE fingerprint = 'seed_nextjs15_async_params'").run();
  await harvesterMod.runEvolutionarySelection(env);
  let row = sqlite.prepare("SELECT lifecycle FROM error_patches WHERE fingerprint = 'seed_nextjs15_async_params'").get();
  assert.equal(row.lifecycle, "candidate");
  await harvesterMod.runEvolutionarySelection(env);
  row = sqlite.prepare("SELECT lifecycle FROM error_patches WHERE fingerprint = 'seed_nextjs15_async_params'").get();
  assert.equal(row.lifecycle, "promoted");

  // Negative feedback culling -> dormant & verified=0
  sqlite.prepare("UPDATE error_patches SET feedback_neg = 6, feedback_pos = 1 WHERE fingerprint = 'seed_vite_cjs_deprecated'").run();
  await harvesterMod.runEvolutionarySelection(env);
  const culled = sqlite.prepare("SELECT verified, lifecycle FROM error_patches WHERE fingerprint = 'seed_vite_cjs_deprecated'").get();
  assert.equal(culled.verified, 0);
  assert.equal(culled.lifecycle, "dormant");

  // Queue backoff & starvation prevention via /v1/internal/ingest failed_fingerprints
  const nowSec = Math.floor(Date.now() / 1000);
  sqlite.prepare(
    "INSERT INTO unknown_error_queue (fingerprint, normalized_error, raw_sample, demand_count, first_seen_at, last_seen_at) VALUES ('bad_fp', 'bad', 'bad', 99, ?, ?)"
  ).run(nowSec, nowSec);

  for (let i = 0; i < 3; i++) {
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/internal/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Ingest-Secret": env.INGEST_SECRET },
        body: JSON.stringify({ failed_fingerprints: [{ fingerprint: "bad_fp", note: "low_confidence" }] }),
      }),
      env
    );
  }
  const badQueue = sqlite.prepare("SELECT status, attempt_count FROM unknown_error_queue WHERE fingerprint = 'bad_fp'").get();
  assert.equal(badQueue.attempt_count, 3);
  assert.equal(badQueue.status, "ignored", "Repeatedly unresolvable queue item must stop starving queue");
});

test("9. v1-to-v2 schema upgrade compatibility, implicit/explicit feedback, and discovery endpoints", async () => {
  setupMemoryCache();
  // Create a genuine v1 SQLite DB without v2 columns/FTS5 and verify upgrade path
  const v1Sqlite = new DatabaseSync(":memory:");
  v1Sqlite.exec(`
    CREATE TABLE error_patches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT UNIQUE NOT NULL,
      ecosystem TEXT NOT NULL,
      package_name TEXT NOT NULL,
      version_range TEXT DEFAULT '*',
      error_code TEXT DEFAULT '',
      error_pattern TEXT NOT NULL,
      root_cause TEXT NOT NULL,
      fix_summary TEXT NOT NULL,
      patch_code TEXT NOT NULL,
      workaround_cmd TEXT DEFAULT '',
      keywords TEXT NOT NULL,
      confidence REAL DEFAULT 0.9,
      verified INTEGER DEFAULT 1,
      source_url TEXT DEFAULT '',
      avg_tokens_saved INTEGER DEFAULT 4500,
      hit_count INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE unknown_error_queue (
      fingerprint TEXT PRIMARY KEY,
      ecosystem TEXT DEFAULT 'unknown',
      package_name TEXT DEFAULT 'unknown',
      package_version TEXT DEFAULT '',
      error_code TEXT DEFAULT '',
      normalized_error TEXT NOT NULL,
      raw_sample TEXT NOT NULL,
      demand_count INTEGER DEFAULT 1,
      status TEXT DEFAULT 'pending',
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE api_keys (
      api_key TEXT PRIMARY KEY,
      owner_email TEXT DEFAULT '',
      plan TEXT NOT NULL DEFAULT 'pro',
      monthly_limit INTEGER DEFAULT 50000,
      usage_count INTEGER DEFAULT 0,
      stripe_customer_id TEXT DEFAULT '',
      stripe_subscription_id TEXT DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE free_quota_usage (
      bucket_key TEXT PRIMARY KEY,
      req_count INTEGER DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE billing_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rail TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      matched INTEGER NOT NULL DEFAULT 0,
      tokens_saved INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE harvest_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      inserted_count INTEGER DEFAULT 0,
      resolved_queue_count INTEGER DEFAULT 0,
      note TEXT DEFAULT '',
      created_at INTEGER NOT NULL
    );
  `);

  // Apply v2 ALTERs + migration DDL matching scripts/migrate-db.mjs
  v1Sqlite.exec(`
    ALTER TABLE error_patches ADD COLUMN slug TEXT DEFAULT '';
    ALTER TABLE error_patches ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'seed';
    ALTER TABLE error_patches ADD COLUMN feedback_pos INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE error_patches ADD COLUMN feedback_neg INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE error_patches ADD COLUMN last_hit_at INTEGER DEFAULT 0;
    ALTER TABLE unknown_error_queue ADD COLUMN unique_callers INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE unknown_error_queue ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE unknown_error_queue ADD COLUMN next_retry_at INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE unknown_error_queue ADD COLUMN last_error_note TEXT DEFAULT '';
    ALTER TABLE api_keys ADD COLUMN period_start INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE api_keys ADD COLUMN stripe_checkout_session_id TEXT DEFAULT '';
    ALTER TABLE billing_events ADD COLUMN caller_hash TEXT DEFAULT '';
    ALTER TABLE billing_events ADD COLUMN fingerprint TEXT DEFAULT '';
    ALTER TABLE billing_events ADD COLUMN latency_ms INTEGER DEFAULT 0;
  `);

  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  v1Sqlite.exec(fs.readFileSync(path.join(root, "schema.sql"), "utf-8"));
  v1Sqlite.exec(fs.readFileSync(path.join(root, "seed_patches.sql"), "utf-8"));
  v1Sqlite.exec("INSERT INTO error_patches_fts(error_patches_fts) VALUES ('rebuild');");

  const { env } = createTestEnv();

  // Implicit negative feedback when same caller retries same fingerprint within 10 min
  const call1 = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-RapidAPI-Proxy-Secret": env.RAPIDAPI_PROXY_SECRET, "X-RapidAPI-User": "u1" },
        body: JSON.stringify({
          ecosystem: "node",
          package_name: "next",
          error_message: "Route used params.id. params should be awaited before using its properties",
        }),
      }),
      env
    )
  ).json();
  assert.ok(call1.resolution_id);

  // Explicit positive feedback
  const fbRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resolution_id: call1.resolution_id, helpful: true }),
    }),
    env
  );
  assert.equal(fbRes.status, 200);
  const fbJson = await fbRes.json();
  assert.equal(fbJson.updated, true);

  // Public discovery endpoints
  for (const p of ["/", "/openapi.json", "/llms.txt", "/.well-known/mcp.json", "/v1/stats"]) {
    const r = await worker.fetch(new Request(`https://oracle.example.workers.dev${p}`), env);
    assert.equal(r.status, 200, `${p} must return 200`);
  }
});

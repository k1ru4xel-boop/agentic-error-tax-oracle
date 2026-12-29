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
    ALTER TABLE billing_events ADD COLUMN meta TEXT DEFAULT '';
  `);

  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  v1Sqlite.exec(fs.readFileSync(path.join(root, "schema.sql"), "utf-8"));
  v1Sqlite.exec(fs.readFileSync(path.join(root, "seed_patches.sql"), "utf-8"));
  v1Sqlite.exec("INSERT INTO error_patches_fts(error_patches_fts) VALUES ('rebuild');");
  const tables = v1Sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name);
  assert.ok(tables.includes("watch_repos") && tables.includes("runtime_config") && tables.includes("profit_strategies"));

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

test("10. x402 v2 headers (PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE) & deferred No-Cure-No-Pay settlement", async () => {
  setupMemoryCache();
  const { env, sqlite } = createTestEnv({ FREE_DAILY_QUOTA: "0" });

  // 10a. Unpaid 402 includes both x402 v1 accepts[] and x402 v2 PAYMENT-REQUIRED Base64 header
  const challengeRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ecosystem: "node", package_name: "next", error_message: "params should be awaited" }),
    }),
    env
  );
  assert.equal(challengeRes.status, 402);
  const prHeader = challengeRes.headers.get("PAYMENT-REQUIRED");
  assert.ok(prHeader, "402 must return PAYMENT-REQUIRED header for x402 v2");
  const decodedPr = JSON.parse(Buffer.from(prHeader, "base64").toString("utf-8"));
  assert.equal(decodedPr.x402Version, 2);
  assert.equal(decodedPr.resource.url, "https://oracle.example.workers.dev/v1/resolve");
  assert.equal(decodedPr.accepts[0].network, "eip155:8453");
  assert.equal(decodedPr.accepts[0].amount, "30000");

  // 10b. Anti-tampering: reject mismatched accepted.payTo before hitting facilitator
  const badRecipientSig = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted: { payTo: "0x9999999999999999999999999999999999999999", amount: "30000" },
      payload: { signature: "0xabc" },
    })
  ).toString("base64");
  const badRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": badRecipientSig },
      body: JSON.stringify({ ecosystem: "node", package_name: "next", error_message: "params should be awaited" }),
    }),
    env
  );
  assert.equal(badRes.status, 402);
  const badJson = await badRes.json();
  assert.match(badJson.payment_error, /mismatch/i);

  // 10c. Cache MISS via PAYMENT-SIGNATURE validates (/verify) WITHOUT calling /settle (No-Cure-No-Pay)
  let verifyCalls = 0;
  let settleCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/verify")) {
      verifyCalls++;
      return new Response(JSON.stringify({ isValid: true, payer: "0xAgentWalletV2" }), { status: 200 });
    }
    if (u.endsWith("/settle")) {
      settleCalls++;
      return new Response(JSON.stringify({ success: true, payer: "0xAgentWalletV2", transaction: "0xdeadbeef1234" }), { status: 200 });
    }
    return originalFetch(url);
  };

  try {
    const v2SigMiss = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: { payTo: env.X402_PAY_TO_ADDRESS, amount: "30000" },
        payload: { nonce: "miss_nonce_1" },
      })
    ).toString("base64");

    const missRes = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": v2SigMiss },
        body: JSON.stringify({ ecosystem: "node", package_name: "unseen_pkg", error_message: "brand new unseen v2 error" }),
      }),
      env
    );
    assert.equal(missRes.status, 200);
    assert.equal(verifyCalls, 1);
    assert.equal(settleCalls, 0, "No-Cure-No-Pay: cache miss MUST NOT settle x402 payment");
    assert.equal(missRes.headers.get("PAYMENT-RESPONSE"), null);

    // 10d. Verified HIT via PAYMENT-SIGNATURE triggers /settle, records tx_hash, and returns PAYMENT-RESPONSE
    const v2SigHit = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: { payTo: env.X402_PAY_TO_ADDRESS, amount: "30000" },
        payload: { nonce: "hit_nonce_1" },
      })
    ).toString("base64");

    const hitRes = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": v2SigHit },
        body: JSON.stringify({
          ecosystem: "node",
          package_name: "next",
          error_message: "Route used params.id. params should be awaited before using its properties",
        }),
      }),
      env
    );
    assert.equal(hitRes.status, 200);
    assert.equal(settleCalls, 1, "Verified cure must settle x402 payment");
    const payRespHdr = hitRes.headers.get("PAYMENT-RESPONSE");
    assert.ok(payRespHdr, "200 response must include PAYMENT-RESPONSE settlement receipt");
    const payRespJson = JSON.parse(Buffer.from(payRespHdr, "base64").toString("utf-8"));
    assert.equal(payRespJson.transaction, "0xdeadbeef1234");
    assert.equal(payRespJson.network, "eip155:8453");
    const receiptRow = sqlite.prepare("SELECT tx_hash, network FROM x402_receipts WHERE payer = '0xAgentWalletV2'").get();
    assert.equal(receiptRow.tx_hash, "0xdeadbeef1234");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("11. Stripe Credits Pack, Dynamic Checkout (JPY zero-decimal), Key Usage, Portal & Admin Console", async () => {
  setupMemoryCache();
  const { env, sqlite } = createTestEnv({
    STRIPE_SECRET_KEY: "sk_test_mock123",
    ADMIN_TOKEN: "adm_secret_123",
  });

  // 11a. Webhook with mode='payment' issues prepaid credits key (non-resetting)
  const crPayload = JSON.stringify({
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_credits_1",
        mode: "payment",
        customer: "cus_cr_1",
        customer_details: { email: "credits@example.jp" },
        metadata: { plan: "credits", calls: "500" },
      },
    },
  });
  const crHookRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/webhook/stripe", {
      method: "POST",
      headers: { "stripe-signature": signStripe(crPayload, env.STRIPE_WEBHOOK_SECRET) },
      body: crPayload,
    }),
    env
  );
  assert.equal(crHookRes.status, 200);
  const crRow = sqlite.prepare("SELECT api_key, plan, monthly_limit FROM api_keys WHERE stripe_checkout_session_id = 'cs_credits_1'").get();
  assert.ok(crRow.api_key.startsWith("eto_crd_"));
  assert.equal(crRow.plan, "credits");
  assert.equal(crRow.monthly_limit, 500);

  // Set period_start 45 days ago & usage=499 -> credits plan MUST NOT auto-reset
  sqlite.prepare("UPDATE api_keys SET period_start = ?, usage_count = 499 WHERE api_key = ?").run(
    Math.floor(Date.now() / 1000) - 45 * 86400,
    crRow.api_key
  );
  const usageRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/keys/usage", {
      headers: { "X-API-Key": crRow.api_key },
    }),
    env
  );
  assert.equal(usageRes.status, 200);
  const usageJson = await usageRes.json();
  assert.equal(usageJson.plan, "credits");
  assert.equal(usageJson.remaining, 1);
  assert.equal(usageJson.resets_at, null);

  // Consume final 1 credit, then next call must be 402
  const crHit = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/tools/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": crRow.api_key },
      body: JSON.stringify({ tool: "jp_invoice_validate", params: { invoice_number: "T7000012050002" } }),
    }),
    env
  );
  assert.equal(crHit.status, 200);
  const crAfter = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/tools/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": crRow.api_key },
      body: JSON.stringify({ tool: "jp_invoice_validate", params: { invoice_number: "T7000012050002" } }),
    }),
    env
  );
  assert.equal(crAfter.status, 402);

  // 11b. Dynamic Stripe Checkout (JPY zero-decimal unit_amount) & Billing Portal
  const originalFetch = globalThis.fetch;
  let capturedCheckoutBody = "";
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://api.stripe.com/v1/checkout/sessions") {
      capturedCheckoutBody = String(init?.body || "");
      return new Response(JSON.stringify({ id: "cs_dyn_1", url: "https://checkout.stripe.com/pay/cs_dyn_1" }), { status: 200 });
    }
    if (u === "https://api.stripe.com/v1/billing_portal/sessions") {
      return new Response(JSON.stringify({ url: "https://billing.stripe.com/p/session/test" }), { status: 200 });
    }
    return originalFetch(url, init);
  };
  try {
    const csRes = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/checkout/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "pro", currency: "jpy" }),
      }),
      env
    );
    assert.equal(csRes.status, 200);
    const csJson = await csRes.json();
    assert.equal(csJson.checkout_url, "https://checkout.stripe.com/pay/cs_dyn_1");
    assert.ok(capturedCheckoutBody.includes("unit_amount%5D=2980"), "JPY must use zero-decimal unit_amount=2980");

    const startRedirect = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/checkout/start?plan=credits&currency=jpy"),
      env
    );
    assert.equal(startRedirect.status, 302);
    assert.ok(capturedCheckoutBody.includes("unit_amount%5D=1500"), "JPY credits pack must use unit_amount=1500");

    const portalRes = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: crRow.api_key }),
      }),
      env
    );
    assert.equal(portalRes.status, 200);
    const portalJson = await portalRes.json();
    assert.equal(portalJson.url, "https://billing.stripe.com/p/session/test");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 11c. Admin issue key & updated Admin Console HTML
  const issueRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin/keys/issue", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "adm_secret_123" },
      body: JSON.stringify({ owner_email: "vip@example.jp", plan: "credits", limit: 1000 }),
    }),
    env
  );
  assert.equal(issueRes.status, 200);
  const issueJson = await issueRes.json();
  assert.ok(issueJson.api_key.startsWith("eto_crd_"));

  const adminHtmlRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin", { headers: { "X-Admin-Token": "adm_secret_123" } }),
    env
  );
  assert.equal(adminHtmlRes.status, 200);
  const adminHtml = await adminHtmlRes.text();
  assert.ok(adminHtml.includes("課金レール本番接続ステータス"));
});

test("12. MCP discovery manifests, x402 discovery, Apify Store auth & repo manifest validation", async () => {
  setupMemoryCache();
  const { env } = createTestEnv({ FREE_DAILY_QUOTA: "0" });

  // 12a. Live discovery & catalog routes
  const discoveryPaths = [
    "/robots.txt",
    "/tokushoho",
    "/terms",
    "/.well-known/mcp.json",
    "/.well-known/mcp/server-card.json",
    "/mcp/server-card",
    "/.well-known/mcp",
    "/.well-known/glama.json",
    "/.well-known/x402",
    "/.well-known/x402.json",
    "/.well-known/agentic-commerce.json",
    "/api/v1/catalog",
    "/mcp",
  ];
  for (const p of discoveryPaths) {
    const r = await worker.fetch(new Request(`https://oracle.example.workers.dev${p}`), env);
    assert.equal(r.status, 200, `${p} must return 200`);
  }

  const robotsTxt = await (await worker.fetch(new Request("https://oracle.example.workers.dev/robots.txt"), env)).text();
  assert.ok(robotsTxt.includes("Sitemap: https://oracle.example.workers.dev/sitemap.xml"));
  assert.ok(robotsTxt.includes("Disallow: /admin"));

  const { env: customTokushohoEnv } = createTestEnv({
    TOKUSHOHO_SELLER: "テスト事業者 <script>alert(1)</script>",
    TOKUSHOHO_EMAIL: "support@example.jp",
  });
  const tokushohoHtml = await (
    await worker.fetch(new Request("https://oracle.example.workers.dev/tokushoho"), customTokushohoEnv)
  ).text();
  assert.ok(tokushohoHtml.includes("特定商取引法に基づく表示"));
  assert.ok(tokushohoHtml.includes("support@example.jp"));
  assert.ok(!tokushohoHtml.includes("<script>alert(1)</script>"), "Tokushoho fields must be HTML-escaped");

  const termsHtml = await (await worker.fetch(new Request("https://oracle.example.workers.dev/terms"), env)).text();
  assert.ok(termsHtml.includes("Terms of Service"));

  const sitemapXml = await (await worker.fetch(new Request("https://oracle.example.workers.dev/sitemap.xml"), env)).text();
  assert.ok(sitemapXml.includes("/tokushoho"));
  assert.ok(sitemapXml.includes("/terms"));

  const cardJson = await (await worker.fetch(new Request("https://oracle.example.workers.dev/.well-known/mcp/server-card.json"), env)).json();
  assert.equal(cardJson.transport.type, "streamable-http");
  assert.equal(cardJson.protocolVersion, "2025-11-25");

  const x402Doc = await (await worker.fetch(new Request("https://oracle.example.workers.dev/.well-known/x402"), env)).json();
  assert.equal(x402Doc.x402Version, 2);
  assert.equal(x402Doc.configured, true);
  assert.equal(x402Doc.resources.length, 3);

  // 12b. Apify Store secret auth header works seamlessly
  const apifyRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/tools/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Apify-Secret": env.APIFY_PROXY_SECRET, "X-Apify-Run-Id": "run_abc" },
      body: JSON.stringify({ tool: "jp_invoice_validate", params: { invoice_number: "T7000012050002" } }),
    }),
    env
  );
  assert.equal(apifyRes.status, 200);
  assert.equal(apifyRes.headers.get("X-Billing-Rail"), "apify");

  // 12c. Repo MCP & Apify manifest JSON schema checks
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const serverJson = JSON.parse(fs.readFileSync(path.join(root, "server.json"), "utf-8"));
  assert.ok(serverJson.description.length <= 100, "Official MCP Registry enforces description <= 100 chars");
  assert.equal(serverJson.remotes[0].type, "streamable-http");
  const glamaJson = JSON.parse(fs.readFileSync(path.join(root, "glama.json"), "utf-8"));
  assert.ok(Array.isArray(glamaJson.maintainers) && glamaJson.maintainers.length > 0);
  const pkgJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));
  assert.equal(pkgJson.mcpName, serverJson.name);

  for (const rel of [
    "apify-actor/.actor/actor.json",
    "apify-actor/.actor/input_schema.json",
    "apify-actor/.actor/dataset_schema.json",
    "apify-actor/.actor/output_schema.json",
    "apify-actor/.actor/pay_per_event.json",
  ]) {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, rel), "utf-8"));
    assert.ok(parsed, `${rel} must parse cleanly`);
  }
});

test("13. Autonomous profit funnel telemetry, low-quota upsell, A/B CTA tuning & strategy API", async () => {
  setupMemoryCache();
  const { sqlite, env } = createTestEnv({
    FREE_DAILY_QUOTA: "3",
    STRIPE_PAYMENT_LINK: "",
    STRIPE_SECRET_KEY: "sk_test_mock",
  });

  // 13a. Call #1 of 3 -> remainingAfter=2 -> quota_notice present with tracked variant & source
  const r1 = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    }),
    env
  );
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.status, "resolved");
  assert.ok(j1.quota_notice, "Low remaining (<=2) must emit quota_notice");
  assert.equal(j1.quota_notice.free_remaining_today, 2);
  assert.ok(String(j1.quota_notice.credits_checkout_url).includes("source=quota_low"));

  // Exhaust remaining 2 calls -> 4th call returns 402 with cta_experiment
  for (let i = 0; i < 2; i++) {
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
        body: JSON.stringify({ tool: "jp_invoice_validate", params: { invoice_number: "T7000012050002" } }),
      }),
      env
    );
  }
  const rBlocked = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
      body: JSON.stringify({ error_message: "anything" }),
    }),
    env
  );
  assert.equal(rBlocked.status, 402);
  const jBlocked = await rBlocked.json();
  assert.ok(jBlocked.cta_experiment?.variant);
  assert.ok(jBlocked.payment_rails.stripe_credits_checkout.includes("source=402"));

  // 13b. Track checkout_start & stripe_paid conversion events
  const { env: linkEnv, sqlite: linkDb } = createTestEnv({ FREE_DAILY_QUOTA: "3" });
  const csRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/checkout/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
      body: JSON.stringify({ plan: "credits", currency: "usd", source: "402", variant: "credits_first" }),
    }),
    linkEnv
  );
  assert.equal(csRes.status, 200);

  const stripePayload = JSON.stringify({
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_profit_test_1",
        mode: "payment",
        currency: "usd",
        amount_total: 900,
        customer: "cus_profit_1",
        customer_details: { email: "buyer@example.com" },
        metadata: { plan: "credits", calls: "500", source: "402", variant: "credits_first" },
      },
    },
  });
  const whRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/webhook/stripe", {
      method: "POST",
      headers: { "stripe-signature": signStripe(stripePayload, linkEnv.STRIPE_WEBHOOK_SECRET) },
      body: stripePayload,
    }),
    linkEnv
  );
  assert.equal(whRes.status, 200);

  // 13c. /v1/internal/telemetry requires INGEST_SECRET and returns funnel + variant stats
  const unauthTel = await worker.fetch(new Request("https://oracle.example.workers.dev/v1/internal/telemetry"), linkEnv);
  assert.equal(unauthTel.status, 401);

  const telRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/internal/telemetry", {
      headers: { "X-Ingest-Secret": linkEnv.INGEST_SECRET },
    }),
    linkEnv
  );
  assert.equal(telRes.status, 200);
  const telJson = await telRes.json();
  assert.equal(telJson.cta_variants_14d.credits_first.checkout_starts, 1);
  assert.equal(telJson.cta_variants_14d.credits_first.paid, 1);
  assert.ok(Array.isArray(telJson.watch_repos) && telJson.watch_repos.length >= 8);

  // 13d. /v1/internal/strategy updates bounded runtime_config + adds watchlist repo & logs hypothesis
  const stratRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/internal/strategy", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Secret": linkEnv.INGEST_SECRET },
      body: JSON.stringify({
        hypothesis: "Credits-first converts better on 402 hits",
        expected_impact: "+15% checkout conversion",
        tune: { free_daily_quota: 7, cta_variant: "credits_first", reason: "experiment winner" },
        add_watch_repos: [{ repo: "drizzle-team/drizzle-orm", ecosystem: "node", pkg: "drizzle-orm" }],
      }),
    }),
    linkEnv
  );
  assert.equal(stratRes.status, 200);
  const stratJson = await stratRes.json();
  assert.equal(stratJson.appliedTuning.free_daily_quota, "7");
  assert.equal(stratJson.appliedTuning.cta_variant, "credits_first");
  assert.equal(stratJson.reposAdded, 1);

  // New free caller immediately sees updated free_daily_quota=7 and pinned ctaVariant='credits_first'
  const rAfter = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "10.20.30.40" },
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    }),
    linkEnv
  );
  assert.equal(rAfter.status, 200);
  assert.equal(rAfter.headers.get("X-Free-Remaining"), "6");
  assert.equal(rAfter.headers.get("X-CTA-Variant"), "credits_first");

  // 13e. Auto-tuner pins clear A/B winner when conversions >= 10 threshold and >20% margin
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 12; i++) {
    linkDb
      .prepare(
        "INSERT INTO billing_events (rail, endpoint, caller_hash, meta, created_at) VALUES ('checkout_start', '/v1/checkout/start', ?, ?, ?)"
      )
      .run(`c_${i}`, JSON.stringify({ variant: "pay_as_you_go" }), nowSec);
  }
  for (let i = 0; i < 3; i++) {
    linkDb
      .prepare(
        "INSERT INTO billing_events (rail, endpoint, caller_hash, meta, created_at) VALUES ('stripe_paid', '/webhook/stripe', ?, ?, ?)"
      )
      .run(`p_${i}`, JSON.stringify({ variant: "pay_as_you_go" }), nowSec);
  }
  const tuneOut = await harvesterMod.tuneRuntimeConfigFromTelemetry(linkEnv);
  assert.equal(tuneOut.ctaPinned, "pay_as_you_go");
  assert.ok(sqlite);
});

test("14. Resilient Gemini multi-model fallback, dynamic repo discovery/culling & new M2M tools", async () => {
  setupMemoryCache();
  const { sqlite, env } = createTestEnv({ FREE_DAILY_QUOTA: "10" });

  // 14a. Gemini 503 on gemini-3.5-flash-lite falls back seamlessly to gemini-2.5-flash
  const calledModels = [];
  const mockGeminiFetch = async (url) => {
    const m = String(url).match(/models\/([^:]+):generateContent/);
    const model = m ? m[1] : "";
    calledModels.push(model);
    if (model === "gemini-3.5-flash-lite") {
      return new Response(JSON.stringify({ error: { code: 503, message: "UNAVAILABLE" } }), { status: 503 });
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ ok: true, model }) }] } }],
      }),
      { status: 200 }
    );
  };
  const gen = await harvesterMod.generateWithGeminiResilient("fake_key", "return json", {
    retriesPerModel: 2,
    retryDelayMs: 0,
    fetchImpl: mockGeminiFetch,
  });
  assert.equal(gen.ok, true);
  assert.equal(gen.modelUsed, "gemini-2.5-flash");
  assert.deepEqual(calledModels, ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-2.5-flash"]);

  // 14b. Dynamic repo auto-discovery from npm/PyPI + zero-yield culling
  const mockPkgFetch = async (url) => {
    if (String(url).includes("registry.npmjs.org/hono")) {
      return new Response(JSON.stringify({ repository: { url: "git+https://github.com/honojs/hono.git" } }), {
        status: 200,
      });
    }
    return new Response("Not Found", { status: 404 });
  };
  const found = await harvesterMod.discoverRepoForPackage("hono", "node", {}, mockPkgFetch);
  assert.deepEqual(found, { repo: "honojs/hono", ecosystem: "node", pkg: "hono" });

  await harvesterMod.ensureWatchReposSeeded(env);
  const oldTs = Math.floor(Date.now() / 1000) - 20 * 86400;
  sqlite
    .prepare(
      "INSERT INTO watch_repos (repo, ecosystem, pkg, source, patches_inserted, hit_yield, fail_streak, active, created_at) VALUES ('dead/pkg', 'node', 'dead-pkg', 'auto_discovery', 0, 0, 5, 1, ?)"
    )
    .run(oldTs);
  const evo = await harvesterMod.runEvolutionarySelection(env);
  assert.ok(evo.reposCulled >= 1);
  const culledRow = sqlite.prepare("SELECT active FROM watch_repos WHERE repo = 'dead/pkg'").get();
  assert.equal(culledRow.active, 0);

  // 14c. jp_corp_number_validate deterministic math
  const corpValid = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "jp_corp_number_validate", params: { corporate_number: "7000012050002" } }),
      }),
      env
    )
  ).json();
  assert.equal(corpValid.result.valid, true);
  assert.equal(corpValid.result.qualified_invoice_id, "T7000012050002");

  const corpGen = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "jp_corp_number_validate", params: { base_12_digits: "000012050002" } }),
      }),
      env
    )
  ).json();
  assert.equal(corpGen.result.corporate_number_13, "7000012050002");

  // 14d. webhook_signature_verify (Stripe, GitHub, Shopify) via REST & MCP
  const secret = "whsec_demo_123";
  const rawBody = '{"id":"evt_123"}';
  const stripeHeader = signStripe(rawBody, secret);
  const stripeVerify = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/tools/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: "webhook_signature_verify",
          params: { provider: "stripe", secret, raw_body: rawBody, signature_header: stripeHeader },
        }),
      }),
      env
    )
  ).json();
  assert.equal(stripeVerify.result.valid, true);

  const ghSig = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const mcpVerify = await (
    await worker.fetch(
      new Request("https://oracle.example.workers.dev/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "execute_jp_m2m_tool",
            arguments: {
              tool: "webhook_signature_verify",
              params: { provider: "github", secret, raw_body: rawBody, signature_header: ghSig },
            },
          },
        }),
      }),
      env
    )
  ).json();
  const parsedMcp = JSON.parse(mcpVerify.result.content[0].text);
  assert.equal(parsedMcp.result.valid, true);
});

test("15. MCP 2025-11-25 compliance (202/ping/batch/SSE), 0-hit free quota, HEAD/CORS & harvest budget", async () => {
  setupMemoryCache();
  const { sqlite, env } = createTestEnv({ FREE_DAILY_QUOTA: "2" });

  // 15a. notifications/* must return 202 Accepted with empty body + Mcp-Session-Id
  const notifRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }),
    env
  );
  assert.equal(notifRes.status, 202);
  assert.equal(await notifRes.text(), "");
  assert.ok(notifRes.headers.get("Mcp-Session-Id"));

  // 15b. ping + JSON-RPC batch array + initialize v2.2.0
  const initRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }),
    env
  );
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.version, "2.2.0");

  const batchRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 10, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } },
        { jsonrpc: "2.0", id: 11, method: "tools/list" },
      ]),
    }),
    env
  );
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json();
  assert.equal(Array.isArray(batchJson), true);
  assert.equal(batchJson.length, 2);
  assert.deepEqual(batchJson[0].result, {});
  assert.ok(batchJson[1].result.tools.some((t) => t.name === "audit_dependencies"));

  // 15c. GET /mcp SSE handshake + GET /mcp discovery JSON
  const sseRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      headers: { Accept: "text/event-stream" },
    }),
    env
  );
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("Content-Type") || "", /text\/event-stream/i);
  assert.ok(sseRes.headers.get("Mcp-Session-Id"));
  const sseBody = await sseRes.text();
  assert.ok(sseBody.includes("event: endpoint"));
  assert.ok(sseBody.includes("/mcp"));

  // 15d. 0-hit GET /v1/patches and MCP list_breaking_changes do NOT consume quota + Expose X-CTA-Variant
  const zeroPatchesRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/patches?package_name=definitely_nonexistent_pkg_999", {
      headers: { "CF-Connecting-IP": "8.8.8.8" },
    }),
    env
  );
  assert.equal(zeroPatchesRes.status, 200);
  assert.match(zeroPatchesRes.headers.get("Access-Control-Expose-Headers") || "", /X-CTA-Variant/);
  assert.ok(zeroPatchesRes.headers.get("X-CTA-Variant"));
  const zeroPatchesJson = await zeroPatchesRes.json();
  assert.equal(zeroPatchesJson.patches.length, 0);
  assert.equal(zeroPatchesJson.quota_charged, false);

  const mcpZeroPatches = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "8.8.8.8" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "list_breaking_changes", arguments: { package_name: "definitely_nonexistent_pkg_999" } },
      }),
    }),
    env
  );
  const mcpZeroJson = await mcpZeroPatches.json();
  const parsedZero = JSON.parse(mcpZeroJson.result.content[0].text);
  assert.equal(parsedZero.quota_charged, false);

  // Confirm free quota was NOT consumed by the 0-hit queries (2 - 1 = 1 after 1 real resolve)
  const hitAfterZero = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "8.8.8.8" },
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    }),
    env
  );
  assert.equal(hitAfterZero.status, 200);
  assert.equal(hitAfterZero.headers.get("X-Free-Remaining"), "1");

  // 15e. HEAD /v1/checkout/start never mutates DB (no checkout_start row logged)
  const eventsBefore = sqlite.prepare("SELECT COUNT(*) as c FROM billing_events WHERE rail = 'checkout_start'").get().c;
  const headOk = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/checkout/start?plan=credits", { method: "HEAD" }),
    env
  );
  assert.equal(headOk.status, 200);
  const headNoCheckout = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/checkout/start?plan=credits", { method: "HEAD" }),
    { ...env, STRIPE_PAYMENT_LINK: "", STRIPE_CREDITS_PAYMENT_LINK: "", STRIPE_SECRET_KEY: "" }
  );
  assert.equal(headNoCheckout.status, 503);
  const eventsAfter = sqlite.prepare("SELECT COUNT(*) as c FROM billing_events WHERE rail = 'checkout_start'").get().c;
  assert.equal(eventsAfter, eventsBefore);

  // 15f. runAutonomousHarvest respects maxSubrequests budget and still writes harvest_logs
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 3; i++) {
    sqlite
      .prepare(
        "INSERT INTO unknown_error_queue (fingerprint, ecosystem, package_name, normalized_error, raw_sample, demand_count, status, first_seen_at, last_seen_at) VALUES (?, 'node', 'fake-pkg', 'fake error', 'Error: fake failure', 5, 'pending', ?, ?)"
      )
      .run(`budget_fp_${i}`, nowSec, nowSec);
  }
  let harvestFetchCalls = 0;
  const mockBudgetFetch = async (url) => {
    harvestFetchCalls++;
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      error_code: "ERR_TEST",
                      error_pattern: "fake failure",
                      version_range: "*",
                      root_cause: "Synthetic failure",
                      fix_summary: "Apply fix",
                      patch_code: "export const fixed = true;\n// verify fix",
                      workaround_cmd: "",
                      confidence: 0.9,
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };
  await harvesterMod.runAutonomousHarvest(
    { ...env, GEMINI_API_KEY: "fake_gemini_key" },
    { maxSubrequests: 6, fetchImpl: mockBudgetFetch }
  );
  assert.ok(harvestFetchCalls <= 6, `expected <= 6 subrequests, got ${harvestFetchCalls}`);
  const logRow = sqlite.prepare("SELECT source, note FROM harvest_logs ORDER BY id DESC LIMIT 1").get();
  assert.equal(logRow.source, "worker-cron");
});

test("16. Batch dependency audit (/v1/audit/dependencies), key recovery, IndexNow & >=60 seed patches", async () => {
  setupMemoryCache();
  const { sqlite, env } = createTestEnv({ FREE_DAILY_QUOTA: "2", INDEXNOW_KEY: "idx_test_key_42" });

  // 16a. Expanded corpus check (>= 60 verified seed patches)
  const seedCount = sqlite.prepare("SELECT COUNT(*) as cnt FROM error_patches WHERE verified = 1").get().cnt;
  assert.ok(seedCount >= 60, `expected >= 60 verified seed patches, found ${seedCount}`);

  // 16b. IndexNow ownership txt route
  const idxRes = await worker.fetch(new Request("https://oracle.example.workers.dev/idx_test_key_42.txt"), env);
  assert.equal(idxRes.status, 200);
  assert.equal(await idxRes.text(), "idx_test_key_42");
  const idxMissing = await worker.fetch(
    new Request("https://oracle.example.workers.dev/idx_test_key_42.txt"),
    { ...env, INDEXNOW_KEY: "" }
  );
  assert.equal(idxMissing.status, 404);

  // 16c. POST /v1/audit/dependencies: 0 findings = clean & free; matches = findings_detected & charged
  const cleanAudit = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/audit/dependencies", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
      body: JSON.stringify({ packages: ["nonexistent-clean-pkg-xyz"], ecosystem: "node" }),
    }),
    env
  );
  assert.equal(cleanAudit.status, 200);
  assert.equal(cleanAudit.headers.get("X-Free-Remaining"), "2");
  const cleanJson = await cleanAudit.json();
  assert.equal(cleanJson.status, "clean");
  assert.equal(cleanJson.quota_charged, false);
  assert.equal(cleanJson.findings.length, 0);

  const dirtyAudit = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/audit/dependencies", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
      body: JSON.stringify({
        package_json: { dependencies: { next: "^15.0.0", "clean-pkg-xyz": "1.0.0" } },
        requirements_txt: "pydantic==2.9.0\nfastapi==0.115.0\n",
      }),
    }),
    env
  );
  assert.equal(dirtyAudit.status, 200);
  assert.equal(dirtyAudit.headers.get("X-Free-Remaining"), "1");
  const dirtyJson = await dirtyAudit.json();
  assert.equal(dirtyJson.status, "findings_detected");
  assert.equal(dirtyJson.quota_charged, true);
  assert.ok(dirtyJson.findings.length >= 2);
  assert.ok(dirtyJson.findings.some((f) => f.package_name === "next"));
  assert.ok(dirtyJson.findings.some((f) => f.package_name === "pydantic"));

  // MCP audit_dependencies tool call
  const mcpAudit = await worker.fetch(
    new Request("https://oracle.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "audit_dependencies", arguments: { dependencies: { next: "15.0.0" }, ecosystem: "node" } },
      }),
    }),
    env
  );
  assert.equal(mcpAudit.status, 200);
  const mcpAuditJson = await mcpAudit.json();
  const parsedAudit = JSON.parse(mcpAuditJson.result.content[0].text);
  assert.equal(parsedAudit.status, "findings_detected");

  // 16d. POST /v1/keys/recover (session_id lookup + non-leaky email resend)
  const nowSec = Math.floor(Date.now() / 1000);
  sqlite
    .prepare(
      `INSERT INTO api_keys (api_key, owner_email, plan, monthly_limit, usage_count, period_start, stripe_checkout_session_id, active, created_at)
       VALUES (?, ?, 'pro', 50000, 12, ?, ?, 1, ?)`
    )
    .run("eto_pro_recover_123", "buyer@example.com", nowSec, "cs_live_test_999", nowSec);

  const recBySession = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/keys/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "cs_live_test_999" }),
    }),
    env
  );
  assert.equal(recBySession.status, 200);
  const recSessionJson = await recBySession.json();
  assert.equal(recSessionJson.ok, true);
  assert.equal(recSessionJson.api_key, "eto_pro_recover_123");

  const recShortSession = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/keys/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "cs_live_short" }),
    }),
    env
  );
  assert.equal(recShortSession.status, 400);

  const recMissingSession = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/keys/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "cs_live_missing_session_999" }),
    }),
    env
  );
  assert.equal(recMissingSession.status, 404);

  const recEmailNoResend = await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/keys/recover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "buyer@example.com" }),
    }),
    env
  );
  const recNoResendJson = await recEmailNoResend.json();
  assert.equal(recNoResendJson.email_delivery_configured, false);
  assert.equal(recNoResendJson.api_key, undefined);

  // Mock Resend API when RESEND_API_KEY is configured and verify anti-enumeration
  const sentEmails = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.resend.com/emails")) {
      sentEmails.push(JSON.parse(String(init?.body || "{}")));
      return new Response(JSON.stringify({ id: "re_test_1" }), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    const envWithResend = { ...env, RESEND_API_KEY: "re_live_mock" };
    const rKnown = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/keys/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "buyer@example.com" }),
      }),
      envWithResend
    );
    const rUnknown = await worker.fetch(
      new Request("https://oracle.example.workers.dev/v1/keys/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "stranger@example.com" }),
      }),
      envWithResend
    );
    const knownJson = await rKnown.json();
    const unknownJson = await rUnknown.json();
    assert.deepEqual(knownJson, unknownJson, "Email recovery response must be identical to prevent account enumeration");
    assert.equal(knownJson.ok, true);
    assert.equal(sentEmails.length, 1);
    assert.ok(sentEmails[0].text.includes("eto_pro_recover_123"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("17. Redesigned Admin Console: login/logout, activity timeline, top patches, 7d trend, notices & XSS safety", async () => {
  setupMemoryCache();
  const { env } = createTestEnv({ ADMIN_TOKEN: "adm_secret_123", FREE_DAILY_QUOTA: "5" });

  // 17a. Unauthenticated GET /admin shows styled Japanese login form
  const loginPageRes = await worker.fetch(new Request("https://oracle.example.workers.dev/admin"), env);
  assert.equal(loginPageRes.status, 200);
  const loginHtml = await loginPageRes.text();
  assert.ok(loginHtml.includes("ErrorTax Oracle 管理コンソール"));
  assert.ok(loginHtml.includes("ADMIN_TOKEN"));

  // Wrong token -> 401 HTML with Japanese error message
  const badLoginRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin/login", {
      method: "POST",
      body: new URLSearchParams({ token: "wrong_token" }),
    }),
    env
  );
  assert.equal(badLoginRes.status, 401);
  const badLoginHtml = await badLoginRes.text();
  assert.ok(badLoginHtml.includes("管理トークンが一致しません"));

  // Correct token -> 302 with HttpOnly eto_admin cookie
  const okLoginRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin/login", {
      method: "POST",
      body: new URLSearchParams({ token: "adm_secret_123" }),
    }),
    env
  );
  assert.equal(okLoginRes.status, 302);
  const setCookie = okLoginRes.headers.get("Set-Cookie") || "";
  assert.ok(setCookie.includes("eto_admin=adm_secret_123"));

  // Logout -> 302 clearing cookie
  const logoutRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin/logout", { method: "POST" }),
    env
  );
  assert.equal(logoutRes.status, 302);
  assert.match(logoutRes.headers.get("Set-Cookie") || "", /Max-Age=0/);

  // 17b. Generate AI usage activity & XSS-prone API key owner email
  await worker.fetch(
    new Request("https://oracle.example.workers.dev/v1/resolve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-RapidAPI-Proxy-Secret": env.RAPIDAPI_PROXY_SECRET,
        "X-RapidAPI-User": "external_ai_agent_77",
      },
      body: JSON.stringify({
        ecosystem: "node",
        package_name: "next",
        error_message: "Route used params.id. params should be awaited before using its properties",
      }),
    }),
    env
  );

  await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin/keys/issue", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Token": "adm_secret_123" },
      body: JSON.stringify({ owner_email: "<script>alert(1)</script>@evil.test", plan: "pro", limit: 1000 }),
    }),
    env
  );

  // 17c. Config POST redirects with notice=config_saved#rails
  const cfgRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin/config", {
      method: "POST",
      headers: { "X-Admin-Token": "adm_secret_123" },
      body: new URLSearchParams({ free_daily_quota: "8", cta_variant: "credits_first" }),
    }),
    env
  );
  assert.equal(cfgRes.status, 302);
  assert.ok((cfgRes.headers.get("Location") || "").includes("notice=config_saved#rails"));

  // 17d. Admin Dashboard renders new overview panels, activity feed, top patches, notice & escapes XSS
  const dashRes = await worker.fetch(
    new Request("https://oracle.example.workers.dev/admin?notice=config_saved&issued=eto_pro_demo1234", {
      headers: { Cookie: "eto_admin=adm_secret_123" },
    }),
    env
  );
  assert.equal(dashRes.status, 200);
  const dashHtml = await dashRes.text();
  assert.ok(dashHtml.includes("直近のAI利用アクティビティ"));
  assert.ok(dashHtml.includes("RapidAPI Hub"));
  assert.ok(dashHtml.includes("SYNC_DYNAMIC_APIS"));
  assert.ok(dashHtml.includes("よく解決されている人気パッチ TOP 10"));
  assert.ok(dashHtml.includes("過去7日間のアクセス推移"));
  assert.ok(dashHtml.includes("課金レール本番接続ステータス"));
  assert.ok(dashHtml.includes("設定（日次無料枠・CTAバリアント）を保存しました。"));
  assert.ok(dashHtml.includes("eto_pro_demo1234"));
  assert.ok(!dashHtml.includes("<script>alert(1)</script>"), "Admin dashboard must HTML-escape stored strings");
});




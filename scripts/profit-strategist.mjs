#!/usr/bin/env node
/**
 * AI Profit Strategist Loop (自律収益分析・仮説検証・改善提案エンジン)
 * 1) Oracleテレメトリ (/v1/internal/telemetry) からファネル転換率・402離脱・A/B結果・未解決需要を取得
 * 2) 外部GitHubトレンド/AI開発エコシステムの破壊的変更動向をスキャン
 * 3) Gemini (マルチモデル・指数バックオフ付き) で仮説立案・安全境界チューニング・新規監視対象/パッチ生成
 * 4) ランタイム安全な改善を即時適用しつつ、大きなコード変更提案は PR（権限制限時は GitHub Issue）として自動起票
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ORACLE_URL = (process.env.ORACLE_URL || "").replace(/\/$/, "");
const INGEST_SECRET = process.env.INGEST_SECRET || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY || "";
const DRY_RUN = process.argv.includes("--dry-run") || process.env.DRY_RUN === "1";

const GEMINI_MODEL_CHAIN = [
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

async function geminiJson(prompt) {
  if (!GEMINI_API_KEY) return null;
  const primary = process.env.GEMINI_MODEL || GEMINI_MODEL_CHAIN[0];
  const models = Array.from(new Set([primary, ...GEMINI_MODEL_CHAIN]));

  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
          }),
        });
        if (res.ok) {
          const data = await res.json();
          const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!txt) break;
          const cleaned = txt.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
          return JSON.parse(cleaned);
        }
        const msg = await res.text().catch(() => "");
        console.warn(`[strategist:gemini] ${model} HTTP ${res.status}: ${msg.slice(0, 160)}`);
        if (res.status !== 429 && res.status < 500) break;
      } catch (e) {
        console.warn(`[strategist:gemini] ${model} err: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, 700 * Math.pow(2, attempt)));
    }
  }
  return null;
}

async function fetchExternalTrends(ghHeaders) {
  const since = new Date(Date.now() - 45 * 86400 * 1000).toISOString().slice(0, 10);
  try {
    const q = encodeURIComponent(`(mcp OR "ai agent" OR typescript OR fastapi OR nextjs) pushed:>${since} stars:>1000`);
    const res = await fetch(
      `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=8`,
      { headers: ghHeaders }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.items || []).map((r) => ({
      repo: r.full_name,
      stars: r.stargazers_count,
      language: r.language || "unknown",
      description: String(r.description || "").slice(0, 120),
    }));
  } catch {
    return [];
  }
}

function buildDeterministicFallbackPlan(telemetry, trends) {
  const funnelMap = new Map((telemetry.funnel_7d || []).map((f) => [f.rail, Number(f.calls || 0)]));
  const blocked = funnelMap.get("blocked_402") || 0;
  const starts = funnelMap.get("checkout_start") || 0;
  const existingRepos = new Set((telemetry.watch_repos || []).map((w) => String(w.repo).toLowerCase()));
  const addRepos = [];

  for (const t of trends) {
    if (addRepos.length >= 2) break;
    if (!existingRepos.has(t.repo.toLowerCase())) {
      const lang = String(t.language || "").toLowerCase();
      const eco = lang.includes("python") ? "python" : "node";
      addRepos.push({ repo: t.repo, ecosystem: eco, pkg: t.repo.split("/")[1] });
    }
  }

  return {
    hypothesis: `Telemetry audit: ${blocked} 402 paywall hits and ${starts} checkout starts in last 7d; expand watchlist into active high-star OSS ecosystems while preserving A/B exploration.`,
    expected_impact: "Increase daily fix catalog coverage and organic search/agent hit rate (+10-20% surface area).",
    tune: null,
    add_watch_repos: addRepos,
    seed_patches: [],
    code_improvement_proposal: [
      `### Deterministic Strategist Audit (${new Date().toISOString().slice(0, 10)})`,
      `- Verified Patches: **${telemetry.summary?.verified_patches ?? 0}**`,
      `- 7d Funnel: Free=${funnelMap.get("free") || 0}, Blocked402=${blocked}, CheckoutStart=${starts}, StripePaid=${funnelMap.get("stripe_paid") || 0}`,
      `- New Active Watchlist Candidates: ${addRepos.map((r) => `\`${r.repo}\``).join(", ") || "None"}`,
      `- Top Unresolved Demand: ${(telemetry.top_queue || []).slice(0, 3).map((q) => `\`${q.package_name}: ${q.normalized_error.slice(0, 50)}\` (${q.demand_count})`).join("; ") || "Empty queue"}`,
    ].join("\n"),
  };
}

function buildReportMarkdown(dateStr, telemetry, plan) {
  return [
    `# AI Profit Strategist Report (${dateStr})`,
    "",
    "## Executive Hypothesis",
    plan.hypothesis || "N/A",
    "",
    `**Expected Impact:** ${plan.expected_impact || "N/A"}`,
    "",
    "## Live Telemetry Snapshot",
    "```json",
    JSON.stringify(
      {
        summary: telemetry.summary,
        runtime_config: telemetry.runtime_config,
        funnel_7d: telemetry.funnel_7d,
        cta_variants_14d: telemetry.cta_variants_14d,
      },
      null,
      2
    ),
    "```",
    "",
    "## Automated Adjustments Applied",
    "```json",
    JSON.stringify(
      {
        tune: plan.tune || null,
        add_watch_repos: plan.add_watch_repos || [],
        synthesized_patches: (plan.seed_patches || []).length,
      },
      null,
      2
    ),
    "```",
    "",
    "## Code / Product Improvement Proposal",
    plan.code_improvement_proposal || "_No structural code change required this cycle._",
    "",
  ].join("\n");
}

async function openPrOrIssue(dateStr, plan, reportMarkdown, ghHeaders) {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || DRY_RUN) return "";
  const [owner, repo] = GITHUB_REPOSITORY.split("/");
  if (!owner || !repo) return "";

  const reportDir = path.resolve(process.cwd(), "reports");
  const reportFile = path.join(reportDir, "latest-profit-strategy.md");
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(reportFile, reportMarkdown, "utf8");

  const branch = `ai/profit-strategy-${dateStr.replace(/-/g, "")}`;
  const title = `[AI Profit Strategist] ${dateStr} Growth & Funnel Report`;

  try {
    execSync('git config user.name "errortax-strategist[bot]"', { stdio: "ignore" });
    execSync('git config user.email "errortax-strategist@users.noreply.github.com"', { stdio: "ignore" });
    execSync(`git checkout -B ${branch}`, { stdio: "pipe" });
    execSync("git add reports/latest-profit-strategy.md", { stdio: "pipe" });
    const status = execSync("git status --porcelain reports/latest-profit-strategy.md").toString().trim();
    if (status) {
      execSync(`git commit -m "chore(ai-strategist): daily profit analysis (${dateStr})"`, { stdio: "pipe" });
      execSync(`git push -f origin ${branch}`, { stdio: "pipe" });

      const prRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
        method: "POST",
        headers: { ...ghHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          head: branch,
          base: "main",
          body: reportMarkdown.slice(0, 60000),
        }),
      });
      if (prRes.ok) {
        const pr = await prRes.json();
        console.log(`[strategist] Opened PR: ${pr.html_url}`);
        return pr.html_url || "";
      }
      const errTxt = await prRes.text().catch(() => "");
      console.warn(`[strategist] PR creation skipped/blocked (${prRes.status}): ${errTxt.slice(0, 180)}`);
    }
  } catch (e) {
    console.warn(`[strategist] Git branch/PR step failed: ${e.message}`);
  }

  // Fallback to updating or opening a GitHub Issue so findings are always actionable in 1 click
  try {
    const listRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues?state=open&per_page=20`,
      { headers: ghHeaders }
    );
    const existing = listRes.ok
      ? (await listRes.json()).find((i) => !i.pull_request && String(i.title || "").startsWith("[AI Profit Strategist]"))
      : null;

    if (existing) {
      const cRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${existing.number}/comments`, {
        method: "POST",
        headers: { ...ghHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ body: reportMarkdown.slice(0, 60000) }),
      });
      if (cRes.ok) {
        console.log(`[strategist] Commented on existing Issue #${existing.number}: ${existing.html_url}`);
        return existing.html_url || "";
      }
    } else {
      const iRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues`, {
        method: "POST",
        headers: { ...ghHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          body: reportMarkdown.slice(0, 60000),
        }),
      });
      if (iRes.ok) {
        const issue = await iRes.json();
        console.log(`[strategist] Created Issue: ${issue.html_url}`);
        return issue.html_url || "";
      }
    }
  } catch (e) {
    console.warn(`[strategist] Issue fallback failed: ${e.message}`);
  }
  return "";
}

async function main() {
  if (!ORACLE_URL || !INGEST_SECRET) {
    console.error("ORACLE_URL and INGEST_SECRET are required.");
    process.exit(1);
  }

  const telRes = await fetch(`${ORACLE_URL}/v1/internal/telemetry`, {
    headers: { "X-Ingest-Secret": INGEST_SECRET },
  });
  if (!telRes.ok) {
    console.error(`[strategist] Telemetry endpoint HTTP ${telRes.status}: ${await telRes.text()}`);
    process.exit(1);
  }
  const telemetry = await telRes.json();

  const ghHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ErrorTax-ProfitStrategist/1.0",
    ...(GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {}),
  };
  const trends = await fetchExternalTrends(ghHeaders);

  const aiPlan = await geminiJson(
    [
      "You are the autonomous Growth & Revenue Strategist for Agentic Error-Tax Oracle (a pay-per-cure error patch & deterministic M2M API with Stripe Pro $19/mo, Credits $9/500 calls, x402 $0.03 USDC, Apify Store, RapidAPI).",
      "Analyze the live conversion telemetry, unresolved error demand queue, low-rated patches, and trending GitHub repos.",
      "Goal: Maximize recurring + credit pack profit while keeping free quota bounded [3..8].",
      `Telemetry JSON:\n${JSON.stringify(telemetry).slice(0, 7000)}`,
      `Trending High-Star OSS:\n${JSON.stringify(trends).slice(0, 2000)}`,
      `Return ONLY valid JSON matching:\n{"hypothesis":"concise 1-2 sentence diagnosis","expected_impact":"quantified expectation","tune":{"free_daily_quota":5,"cta_variant":"auto","reason":"why"} | null,"add_watch_repos":[{"repo":"owner/name","ecosystem":"node|python|cloudflare|jp-api","pkg":"package-name"}],"seed_patches":[{"ecosystem":"node","package_name":"pkg","version_range":">=x","error_code":"CODE","error_pattern":"exact error text","root_cause":"1 sentence","fix_summary":"1 sentence","patch_code":"minimal fix code >=20 chars","workaround_cmd":"","confidence":0.9}],"code_improvement_proposal":"Markdown proposal (tools, SEO, pricing tests) for maintainer review"}`,
    ].join("\n\n")
  );

  const plan = aiPlan && aiPlan.hypothesis ? aiPlan : buildDeterministicFallbackPlan(telemetry, trends);
  const dateStr = new Date().toISOString().slice(0, 10);
  const reportMarkdown = buildReportMarkdown(dateStr, telemetry, plan);

  if (DRY_RUN) {
    console.log("[strategist:dry-run] Generated plan:\n", JSON.stringify(plan, null, 2));
    return;
  }

  // 1. Ingest any high-confidence seed patches suggested by Strategist
  const validPatches = (plan.seed_patches || []).filter(
    (p) => p && Number(p.confidence) >= 0.85 && String(p.patch_code || "").trim().length >= 20 && p.error_pattern
  );
  if (validPatches.length > 0) {
    const ingRes = await fetch(`${ORACLE_URL}/v1/internal/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Secret": INGEST_SECRET },
      body: JSON.stringify({
        patches: validPatches.slice(0, 3).map((p) => ({ ...p, source_url: "ai-profit-strategist" })),
      }),
    });
    console.log("[strategist] Seed patch ingest:", ingRes.status);
  }

  // 2. Open PR (or Issue if PR creation blocked by repo settings) for code/product proposal
  const prOrIssueUrl = await openPrOrIssue(dateStr, plan, reportMarkdown, ghHeaders);

  // 3. Apply bounded runtime tuning + watchlist additions + persist strategy log
  const safeTune = plan.tune
    ? {
        ...(Number.isFinite(Number(plan.tune.free_daily_quota))
          ? { free_daily_quota: Math.min(8, Math.max(3, Math.round(Number(plan.tune.free_daily_quota)))) }
          : {}),
        ...(plan.tune.cta_variant && ["auto", "roi_first", "credits_first", "pay_as_you_go"].includes(plan.tune.cta_variant)
          ? { cta_variant: plan.tune.cta_variant }
          : {}),
        reason: String(plan.tune.reason || plan.hypothesis).slice(0, 220),
      }
    : undefined;

  const stratRes = await fetch(`${ORACLE_URL}/v1/internal/strategy`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Secret": INGEST_SECRET },
    body: JSON.stringify({
      hypothesis: plan.hypothesis,
      action_type: safeTune ? "config_tune" : prOrIssueUrl.includes("/pull/") ? "pr_proposal" : "issue_proposal",
      expected_impact: plan.expected_impact || "",
      status: safeTune ? "applied" : prOrIssueUrl.includes("/pull/") ? "pr_opened" : prOrIssueUrl ? "issue_opened" : "proposed",
      pr_or_issue_url: prOrIssueUrl,
      metrics_snapshot: { summary: telemetry.summary, funnel_7d: telemetry.funnel_7d },
      tune: safeTune,
      add_watch_repos: (plan.add_watch_repos || []).slice(0, 3),
    }),
  });
  console.log("[strategist] Strategy persisted:", stratRes.status, await stratRes.text());
}

main().catch((err) => {
  console.error("[strategist] Fatal:", err);
  process.exit(1);
});

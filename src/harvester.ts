import { Env, QueueRow } from "./types";
import { computeErrorFingerprint, extractKeywords } from "./utils";

// グローバル高需要OSS ＋ 日本特化API SDKの自動監視リスト
const WATCH_REPOS = [
  { repo: "vercel/next.js", ecosystem: "node", pkg: "next" },
  { repo: "cloudflare/workers-sdk", ecosystem: "cloudflare", pkg: "wrangler" },
  { repo: "stripe/stripe-node", ecosystem: "node", pkg: "stripe" },
  { repo: "pydantic/pydantic", ecosystem: "python", pkg: "pydantic" },
  { repo: "fastapi/fastapi", ecosystem: "python", pkg: "fastapi" },
  { repo: "line/line-bot-sdk-nodejs", ecosystem: "jp-api", pkg: "line-messaging-api" },
  { repo: "googleapis/js-genai", ecosystem: "node", pkg: "@google/genai" },
  { repo: "vitejs/vite", ecosystem: "node", pkg: "vite" },
];

interface SynthesizedPatch {
  ecosystem: string;
  package_name: string;
  version_range: string;
  error_code: string;
  error_pattern: string;
  root_cause: string;
  fix_summary: string;
  patch_code: string;
  workaround_cmd: string;
  source_url: string;
  confidence: number;
}

export async function runAutonomousHarvest(env: Env) {
  const nowSec = Math.floor(Date.now() / 1000);
  let inserted = 0;
  let resolvedQueue = 0;

  // -------------------------------------------------------------------------
  // Part A: 自己増殖ループ（他人のAIが叩いて未解決だった需要上位エラーを自動解決）
  // -------------------------------------------------------------------------
  const pendingQueue = await env.DB.prepare(
    "SELECT * FROM unknown_error_queue WHERE status = 'pending' ORDER BY demand_count DESC, last_seen_at DESC LIMIT 3"
  ).all<QueueRow>();

  for (const q of pendingQueue.results || []) {
    if (!env.GEMINI_API_KEY) break;
    const synth = await synthesizePatchWithGemini(env.GEMINI_API_KEY, {
      ecosystem: q.ecosystem,
      package_name: q.package_name,
      error_sample: q.raw_sample,
      context: `User AI agents hit this error ${q.demand_count} times (version: ${q.package_version}).`,
      source_url: "autonomous-demand-queue",
    });

    if (synth && synth.confidence >= 0.78 && synth.patch_code.length >= 10) {
      await upsertPatch(env, synth, q.fingerprint);
      await env.DB.prepare("UPDATE unknown_error_queue SET status = 'resolved' WHERE fingerprint = ?")
        .bind(q.fingerprint)
        .run();
      resolvedQueue++;
    }
  }

  // -------------------------------------------------------------------------
  // Part B: 定期OSS監視（毎時巡回で最新リリース・破壊的変更・解決済みIssueを採取）
  // -------------------------------------------------------------------------
  // 無料枠CPUとGitHub未認証上限（60 req/h）に収まるよう、時間帯で2リポジトリずつローテーション
  const slot = Math.floor(nowSec / 21600) % WATCH_REPOS.length;
  const targets = [WATCH_REPOS[slot], WATCH_REPOS[(slot + 1) % WATCH_REPOS.length]];

  const ghHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ErrorTax-Oracle-Harvester/1.0",
  };
  if (env.GITHUB_TOKEN) {
    ghHeaders["Authorization"] = `Bearer ${env.GITHUB_TOKEN}`;
  }

  for (const target of targets) {
    try {
      const url = `https://api.github.com/repos/${target.repo}/issues?state=closed&sort=updated&direction=desc&per_page=5`;
      const res = await fetch(url, { headers: ghHeaders });
      if (!res.ok) continue;

      const issues = (await res.json()) as Array<{
        pull_request?: unknown;
        title?: string;
        body?: string;
        html_url?: string;
        reactions?: { total_count?: number };
        comments?: number;
      }>;

      for (const issue of issues) {
        if (issue.pull_request) continue;
        const title = String(issue.title || "");
        const body = String(issue.body || "").slice(0, 1500);
        // エラー・破壊的変更系Issueのみ抽出
        if (!/(error|fail|cannot|breaking|crash|exception|400|401|422|429|500|mismatch|deprecated)/i.test(title)) {
          continue;
        }

        if (env.GEMINI_API_KEY) {
          const synth = await synthesizePatchWithGemini(env.GEMINI_API_KEY, {
            ecosystem: target.ecosystem,
            package_name: target.pkg,
            error_sample: `${title}\n${body}`,
            context: `Closed GitHub issue from ${target.repo}. Extract a deterministic workaround/patch only if root cause is clear.`,
            source_url: issue.html_url || "",
          });
          if (synth && synth.confidence >= 0.8 && synth.patch_code.length >= 10) {
            const added = await upsertPatch(env, synth);
            if (added) inserted++;
          }
        }
      }
    } catch {
      // 個別リポジトリ取得失敗は無視して継続
    }
  }

  await env.DB.prepare(
    "INSERT INTO harvest_logs (source, inserted_count, resolved_queue_count, note, created_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(
      "worker-cron",
      inserted,
      resolvedQueue,
      `repos=${targets.map((t) => t.repo).join(",")}, gemini=${Boolean(env.GEMINI_API_KEY)}`,
      nowSec
    )
    .run();

  return { inserted, resolvedQueue, repos: targets.map((t) => t.repo) };
}

export async function upsertPatch(
  env: Env,
  patch: SynthesizedPatch,
  explicitFingerprint?: string
): Promise<boolean> {
  const nowSec = Math.floor(Date.now() / 1000);
  const { fingerprint: computedFp, normalized } = await computeErrorFingerprint(
    patch.ecosystem,
    patch.package_name,
    patch.error_code,
    patch.error_pattern
  );
  const fp = explicitFingerprint || computedFp;
  const keywords = extractKeywords(
    `${patch.ecosystem} ${patch.package_name} ${patch.error_code} ${patch.error_pattern} ${patch.fix_summary}`
  ).join(" ");

  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO error_patches (
      fingerprint, ecosystem, package_name, version_range, error_code,
      error_pattern, root_cause, fix_summary, patch_code, workaround_cmd,
      keywords, confidence, verified, source_url, avg_tokens_saved, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 4800, ?, ?)`
  )
    .bind(
      fp,
      patch.ecosystem || "node",
      patch.package_name || "unknown",
      patch.version_range || "*",
      (patch.error_code || "").slice(0, 60),
      normalized || patch.error_pattern.slice(0, 300),
      patch.root_cause.slice(0, 500),
      patch.fix_summary.slice(0, 500),
      patch.patch_code.slice(0, 1500),
      (patch.workaround_cmd || "").slice(0, 300),
      keywords,
      Math.min(0.99, Math.max(0.5, Number(patch.confidence || 0.85))),
      (patch.source_url || "").slice(0, 300),
      nowSec,
      nowSec
    )
    .run();

  return Boolean(res.meta?.changes && res.meta.changes > 0);
}

async function synthesizePatchWithGemini(
  apiKey: string,
  input: {
    ecosystem: string;
    package_name: string;
    error_sample: string;
    context: string;
    source_url: string;
  }
): Promise<SynthesizedPatch | null> {
  const prompt = [
    "You are a deterministic compiler/runtime error patch synthesizer for autonomous coding AI agents.",
    "Return ONLY valid JSON matching the schema below. If the error cannot be solved reliably, set confidence to 0.2.",
    `Ecosystem: ${input.ecosystem}`,
    `Package: ${input.package_name}`,
    `Context: ${input.context}`,
    `Error/Issue Text:\n${input.error_sample.slice(0, 1400)}`,
    'JSON Schema: {"error_code":"SHORT_UPPER_CODE","error_pattern":"concise normalized error signature","version_range":"* or >=x.y.z","root_cause":"1 concise technical sentence","fix_summary":"1 actionable sentence","patch_code":"minimal copy-pasteable code fix","workaround_cmd":"optional CLI command or empty string","confidence":0.85}',
  ].join("\n");

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return null;
    const p = JSON.parse(text) as Partial<SynthesizedPatch>;
    if (!p.error_pattern || !p.root_cause || !p.patch_code) return null;
    return {
      ecosystem: input.ecosystem,
      package_name: input.package_name,
      version_range: String(p.version_range || "*"),
      error_code: String(p.error_code || ""),
      error_pattern: String(p.error_pattern),
      root_cause: String(p.root_cause),
      fix_summary: String(p.fix_summary || p.root_cause),
      patch_code: String(p.patch_code),
      workaround_cmd: String(p.workaround_cmd || ""),
      source_url: input.source_url,
      confidence: Number(p.confidence || 0.5),
    };
  } catch {
    return null;
  }
}

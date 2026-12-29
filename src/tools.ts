import { AuthResult, buildQuotaChargeStatement } from "./resolver";
import { Env } from "./types";
import { bytesToBase64, bytesToHex, hmacSha256, md5Bytes, timingSafeEqual } from "./utils";

export type JpToolName =
  | "jp_invoice_validate"
  | "jp_paypay_opa_sign"
  | "jp_line_signature_verify"
  | "jp_stripe_amount_normalize"
  | "jp_jgrants_build_query"
  | "jp_era_zengin_normalize"
  | "jp_corp_number_validate"
  | "webhook_signature_verify";

export interface ToolExecuteInput {
  tool: string;
  params: Record<string, unknown>;
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

function computeCorporateCheckDigit(twelveDigits: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = Number(twelveDigits[11 - i]);
    const posFromRight = i + 1;
    const weight = posFromRight % 2 === 1 ? 1 : 2;
    sum += digit * weight;
  }
  return 9 - (sum % 9);
}

function normalizeEraToIso(raw: string): {
  iso_date: string | null;
  fiscal_year: number | null;
  era_name: string | null;
  valid: boolean;
  reason?: string;
} {
  const s = raw.normalize("NFKC").trim();
  const isoMatch = s.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const valid = dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
    if (!valid) return { iso_date: null, fiscal_year: null, era_name: null, valid: false, reason: "Invalid calendar date" };
    return {
      iso_date: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
      fiscal_year: m >= 4 ? y : y - 1,
      era_name: "AD",
      valid: true,
    };
  }

  const m = s.match(/^(令和|平成|昭和|大正|R|H|S|T)\s*(元|\d{1,2})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?$/i);
  if (!m) {
    return { iso_date: null, fiscal_year: null, era_name: null, valid: false, reason: "Unrecognized Japanese date format" };
  }

  const eraKey = m[1].toUpperCase();
  const eraYear = m[2] === "元" ? 1 : Number(m[2]);
  const month = Number(m[3]);
  const day = Number(m[4]);

  const eraOffsets: Record<string, { offset: number; label: string }> = {
    "令和": { offset: 2018, label: "令和" },
    R: { offset: 2018, label: "令和" },
    "平成": { offset: 1988, label: "平成" },
    H: { offset: 1988, label: "平成" },
    "昭和": { offset: 1925, label: "昭和" },
    S: { offset: 1925, label: "昭和" },
    "大正": { offset: 1911, label: "大正" },
    T: { offset: 1911, label: "大正" },
  };

  const info = eraOffsets[eraKey];
  if (!info) return { iso_date: null, fiscal_year: null, era_name: null, valid: false, reason: "Unknown era" };

  const y = info.offset + eraYear;
  const dt = new Date(Date.UTC(y, month - 1, day));
  const valid = dt.getUTCFullYear() === y && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
  if (!valid) return { iso_date: null, fiscal_year: null, era_name: info.label, valid: false, reason: "Invalid calendar date" };

  const iso = `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return {
    iso_date: iso,
    fiscal_year: month >= 4 ? y : y - 1,
    era_name: info.label,
    valid: true,
  };
}

function toZenginHalfWidth(input: string): { normalized: string; rejected_chars: string[] } {
  const fullToHalfKatakana: Record<string, string> = {
    ア: "ｱ", イ: "ｲ", ウ: "ｳ", エ: "ｴ", オ: "ｵ",
    カ: "ｶ", キ: "ｷ", ク: "ｸ", ケ: "ｹ", コ: "ｺ",
    サ: "ｻ", シ: "ｼ", ス: "ｽ", セ: "ｾ", ソ: "ｿ",
    タ: "ﾀ", チ: "ﾁ", ツ: "ﾂ", テ: "ﾃ", ト: "ﾄ",
    ナ: "ﾅ", ニ: "ﾆ", ヌ: "ﾇ", ネ: "ﾈ", ノ: "ﾉ",
    ハ: "ﾊ", ヒ: "ﾋ", フ: "ﾌ", ヘ: "ﾍ", ホ: "ﾎ",
    マ: "ﾏ", ミ: "ﾐ", ム: "ﾑ", メ: "ﾒ", モ: "ﾓ",
    ヤ: "ﾔ", ユ: "ﾕ", ヨ: "ﾖ",
    ラ: "ﾗ", リ: "ﾘ", ル: "ﾙ", レ: "ﾚ", ロ: "ﾛ",
    ワ: "ﾜ", ヲ: "ｦ", ン: "ﾝ",
    ァ: "ｱ", ィ: "ｲ", ゥ: "ｳ", ェ: "ｴ", ォ: "ｵ",
    ャ: "ﾔ", ュ: "ﾕ", ョ: "ﾖ", ッ: "ﾂ",
    ガ: "ｶﾞ", ギ: "ｷﾞ", グ: "ｸﾞ", ゲ: "ｹﾞ", ゴ: "ｺﾞ",
    ザ: "ｻﾞ", ジ: "ｼﾞ", ズ: "ｽﾞ", ゼ: "ｾﾞ", ゾ: "ｿﾞ",
    ダ: "ﾀﾞ", ヂ: "ﾁﾞ", ヅ: "ﾂﾞ", デ: "ﾃﾞ", ド: "ﾄﾞ",
    バ: "ﾊﾞ", ビ: "ﾋﾞ", ブ: "ﾌﾞ", ベ: "ﾍﾞ", ボ: "ﾎﾞ",
    パ: "ﾊﾟ", ピ: "ﾋﾟ", プ: "ﾌﾟ", ペ: "ﾍﾟ", ポ: "ﾎﾟ",
    ヴ: "ｳﾞ", ー: "ｰ", "（": "(", "）": ")", "「": "｢", "」": "｣", "、": "､", "・": "･",
  };
  const hiraToKata = input.replace(/[\u3041-\u3096]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
  const halfAscii = hiraToKata.normalize("NFKC").toUpperCase();
  let out = "";
  const rejected: string[] = [];
  for (const ch of halfAscii) {
    const mapped = fullToHalfKatakana[ch] || ch;
    if (/^[A-Z0-9ｱ-ﾝﾞﾟ｢｣､･ｰ().\-/ ]+$/.test(mapped)) {
      out += mapped;
    } else {
      rejected.push(ch);
    }
  }
  return { normalized: out.replace(/\s+/g, " ").trim(), rejected_chars: Array.from(new Set(rejected)) };
}

export const PROMOTED_TOOL_CATALOG = [
  {
    name: "jp_invoice_validate",
    description: "Validate & normalize Japanese Qualified Invoice Issuer ID (T + 13 digits) using NTA check-digit math.",
  },
  {
    name: "jp_paypay_opa_sign",
    description: "Generate exact PayPay OPA HMAC-SHA256 Authorization header (fixing GET empty literal & MD5 body hash bugs).",
  },
  {
    name: "jp_line_signature_verify",
    description: "Verify or compute X-Line-Signature (HMAC-SHA256 Base64 over exact raw request body).",
  },
  {
    name: "jp_stripe_amount_normalize",
    description: "Normalize Stripe unit_amount preventing JPY 100x zero-decimal overcharge bugs.",
  },
  {
    name: "jp_jgrants_build_query",
    description: "Build valid Digital Agency jGrants /exp/v1/public/subsidies URL preventing 400 missing-parameter errors.",
  },
  {
    name: "jp_era_zengin_normalize",
    description: "Convert Japanese era dates (令和/平成/R8) to ISO/fiscal year and normalize text/bank codes to Zengin half-width.",
  },
  {
    name: "jp_corp_number_validate",
    description: "Validate 13-digit Japanese NTA Corporate Number (houjin bangou without T) or compute check digit from 12 base digits.",
  },
  {
    name: "webhook_signature_verify",
    description: "Deterministic HMAC-SHA256 webhook signature validator/generator for Stripe (t=,v1=), GitHub (sha256=), Shopify (Base64), and generic HMAC.",
  },
];

export async function executePromotedTool(
  env: Env,
  input: ToolExecuteInput,
  auth: AuthResult
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const startMs = Date.now();
  const nowSec = Math.floor(startMs / 1000);
  const p = input.params || {};
  let result: Record<string, unknown> | null = null;

  switch (input.tool) {
    case "jp_invoice_validate": {
      const raw = String(p.invoice_number || "").normalize("NFKC").replace(/[\s-]/g, "").toUpperCase();
      const digitsOnly = raw.startsWith("T") ? raw.slice(1) : raw;
      if (!/^\d{13}$/.test(digitsOnly)) {
        result = {
          valid: false,
          normalized: null,
          reason: "Japanese Qualified Invoice registration number must be T followed by 13 digits.",
        };
      } else {
        const actualCheck = Number(digitsOnly[0]);
        const base12 = digitsOnly.slice(1);
        const expectedCheck = computeCorporateCheckDigit(base12);
        const valid = actualCheck === expectedCheck;
        result = {
          valid,
          normalized: `T${digitsOnly}`,
          corporate_number: digitsOnly,
          check_digit_actual: actualCheck,
          check_digit_expected: expectedCheck,
          ...(valid ? {} : { reason: `Check digit mismatch: expected leading digit ${expectedCheck}, got ${actualCheck}` }),
        };
      }
      break;
    }

    case "jp_paypay_opa_sign": {
      const apiKey = String(p.api_key || "");
      const apiSecret = String(p.api_secret || "");
      const requestUri = String(p.request_uri || "");
      const method = String(p.method || "GET").toUpperCase();
      const bodyStr = p.body ? String(p.body) : "";
      const nonce = String(p.nonce || crypto.randomUUID().slice(0, 8));
      const epoch = String(p.epoch || Math.floor(Date.now() / 1000));
      if (!apiKey || !apiSecret || !requestUri) {
        return { ok: false, status: 400, body: { error: "api_key, api_secret, and request_uri are required" } };
      }
      const isBodyMethod = method === "POST" || method === "PUT" || method === "PATCH";
      const contentType = isBodyMethod ? String(p.content_type || "application/json") : "empty";
      let hash = "empty";
      if (isBodyMethod && bodyStr.length > 0) {
        const combined = new TextEncoder().encode(contentType + bodyStr);
        hash = bytesToBase64(md5Bytes(combined));
      }
      const canonical = [requestUri, method, nonce, epoch, contentType, hash].join("\n");
      const mac = await hmacSha256(apiSecret, canonical);
      const signature = bytesToBase64(mac);
      result = {
        authorization_header: `hmac OPA-Auth:${apiKey}:${signature}:${nonce}:${epoch}:${hash}`,
        canonical_payload: canonical,
        content_type_used: contentType,
        hash_used: hash,
      };
      break;
    }

    case "jp_line_signature_verify": {
      const channelSecret = String(p.channel_secret || "");
      const rawBody = String(p.raw_body || "");
      const suppliedSig = String(p.x_line_signature || "");
      if (!channelSecret || rawBody === "") {
        return { ok: false, status: 400, body: { error: "channel_secret and raw_body are required" } };
      }
      const mac = await hmacSha256(channelSecret, rawBody);
      const expected = bytesToBase64(mac);
      result = {
        expected_signature: expected,
        ...(suppliedSig ? { valid: timingSafeEqual(suppliedSig, expected) } : {}),
      };
      break;
    }

    case "jp_stripe_amount_normalize": {
      const currency = String(p.currency || "jpy").trim().toLowerCase();
      const majorAmount = Number(p.amount);
      if (!Number.isFinite(majorAmount) || majorAmount < 0) {
        return { ok: false, status: 400, body: { error: "Valid non-negative numeric amount is required" } };
      }
      const isZeroDecimal = ZERO_DECIMAL_CURRENCIES.has(currency);
      const unitAmount = isZeroDecimal ? Math.round(majorAmount) : Math.round(majorAmount * 100);
      result = {
        currency,
        zero_decimal: isZeroDecimal,
        input_major_amount: majorAmount,
        stripe_unit_amount: unitAmount,
        warning: isZeroDecimal ? "Do NOT multiply by 100 for this currency." : null,
      };
      break;
    }

    case "jp_jgrants_build_query": {
      const kwRaw = String(p.keyword || "DX").trim();
      const keyword = kwRaw.length >= 2 ? kwRaw : `${kwRaw}支援`.slice(0, 10);
      const sort = ["created_date", "acceptance_start_datetime", "acceptance_end_datetime"].includes(String(p.sort || ""))
        ? String(p.sort)
        : "created_date";
      const order = String(p.order || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";
      const acceptance = p.acceptance === 0 || p.acceptance === "0" ? "0" : "1";
      const qs = new URLSearchParams({ keyword, sort, order, acceptance });
      if (p.target_area_search) qs.set("target_area_search", String(p.target_area_search));
      if (p.industry) qs.set("industry", String(p.industry));
      result = {
        url: `https://api.jgrants-portal.go.jp/exp/v1/public/subsidies?${qs.toString()}`,
        params: Object.fromEntries(qs.entries()),
      };
      break;
    }

    case "jp_era_zengin_normalize": {
      const out: Record<string, unknown> = {};
      if (p.date !== undefined) out.date = normalizeEraToIso(String(p.date));
      if (p.text !== undefined) out.zengin_text = toZenginHalfWidth(String(p.text));
      if (p.bank_code !== undefined) {
        const digits = String(p.bank_code).normalize("NFKC").replace(/\D/g, "");
        out.bank_code = digits.padStart(4, "0").slice(0, 4);
      }
      if (p.branch_code !== undefined) {
        const digits = String(p.branch_code).normalize("NFKC").replace(/\D/g, "");
        out.branch_code = digits.padStart(3, "0").slice(0, 3);
      }
      result = out;
      break;
    }

    case "jp_corp_number_validate": {
      const raw = String(p.corporate_number ?? p.number ?? "").normalize("NFKC").replace(/[\s-]/g, "").toUpperCase();
      const base12Input = p.base_12_digits !== undefined ? String(p.base_12_digits).normalize("NFKC").replace(/\D/g, "") : "";

      if (base12Input && /^\d{12}$/.test(base12Input)) {
        const cd = computeCorporateCheckDigit(base12Input);
        const corp13 = `${cd}${base12Input}`;
        result = {
          valid: true,
          generated: true,
          corporate_number_13: corp13,
          qualified_invoice_id: `T${corp13}`,
          check_digit: cd,
          base_12_digits: base12Input,
        };
        break;
      }

      const strippedPrefix = raw.startsWith("T");
      const digitsOnly = strippedPrefix ? raw.slice(1) : raw;
      if (!/^\d{13}$/.test(digitsOnly)) {
        result = {
          valid: false,
          corporate_number_13: null,
          qualified_invoice_id: null,
          reason: "Corporate Number must be exactly 13 digits (without 'T' prefix)",
        };
        break;
      }
      const actualCheck = Number(digitsOnly[0]);
      const base12 = digitsOnly.slice(1);
      const expectedCheck = computeCorporateCheckDigit(base12);
      const valid = actualCheck === expectedCheck;
      result = {
        valid,
        stripped_invoice_prefix: strippedPrefix,
        corporate_number_13: valid ? digitsOnly : `${expectedCheck}${base12}`,
        qualified_invoice_id: valid ? `T${digitsOnly}` : `T${expectedCheck}${base12}`,
        actual_check_digit: actualCheck,
        expected_check_digit: expectedCheck,
      };
      break;
    }

    case "webhook_signature_verify": {
      const provider = String(p.provider || "hmac_sha256").trim().toLowerCase();
      const secret = String(p.secret || "");
      const rawBody = typeof p.raw_body === "string" ? p.raw_body : p.raw_body !== undefined ? JSON.stringify(p.raw_body) : "";
      const sigHeader = String(p.signature_header || p.signature || "").trim();

      if (!secret || rawBody === "") {
        return { ok: false, status: 400, body: { error: "secret and raw_body are required" } };
      }

      if (provider === "stripe") {
        const tsParam = p.timestamp !== undefined ? String(p.timestamp) : "";
        let headerTs = tsParam;
        const headerV1s: string[] = [];
        if (sigHeader) {
          for (const part of sigHeader.split(",")) {
            const eq = part.indexOf("=");
            if (eq <= 0) continue;
            const k = part.slice(0, eq).trim();
            const v = part.slice(eq + 1).trim();
            if (k === "t") headerTs = v;
            if (k === "v1") headerV1s.push(v);
          }
        }
        const tsToSign = headerTs || String(nowSec);
        const mac = await hmacSha256(secret, `${tsToSign}.${rawBody}`);
        const expectedHex = bytesToHex(mac);
        const tolerance = p.timestamp_tolerance_sec !== undefined ? Number(p.timestamp_tolerance_sec) : 300;
        const timestampOk = tolerance <= 0 ? true : Math.abs(nowSec - Number(tsToSign)) <= tolerance;
        const sigOk = headerV1s.length > 0 ? headerV1s.some((s) => timingSafeEqual(s.toLowerCase(), expectedHex)) : undefined;
        result = {
          provider: "stripe",
          expected_header: `t=${tsToSign},v1=${expectedHex}`,
          expected_v1: expectedHex,
          timestamp: tsToSign,
          ...(sigOk !== undefined ? { signature_valid: sigOk, timestamp_valid: timestampOk, valid: sigOk && timestampOk } : {}),
        };
      } else if (provider === "github") {
        const mac = await hmacSha256(secret, rawBody);
        const expectedHeader = `sha256=${bytesToHex(mac)}`;
        result = {
          provider: "github",
          expected_header: expectedHeader,
          ...(sigHeader ? { valid: timingSafeEqual(sigHeader.toLowerCase(), expectedHeader) } : {}),
        };
      } else if (provider === "shopify") {
        const mac = await hmacSha256(secret, rawBody);
        const expectedBase64 = bytesToBase64(mac);
        result = {
          provider: "shopify",
          expected_header: expectedBase64,
          ...(sigHeader ? { valid: timingSafeEqual(sigHeader, expectedBase64) } : {}),
        };
      } else {
        const mac = await hmacSha256(secret, rawBody);
        const expectedHex = bytesToHex(mac);
        const expectedBase64 = bytesToBase64(mac);
        const normalizedSupplied = sigHeader.startsWith("sha256=") ? sigHeader.slice(7) : sigHeader;
        result = {
          provider: "hmac_sha256",
          expected_hex: expectedHex,
          expected_base64: expectedBase64,
          ...(sigHeader
            ? {
                valid:
                  timingSafeEqual(normalizedSupplied.toLowerCase(), expectedHex) ||
                  timingSafeEqual(sigHeader, expectedBase64),
              }
            : {}),
        };
      }
      break;
    }

    default:
      return {
        ok: false,
        status: 404,
        body: { error: `Unknown tool: ${input.tool}`, available_tools: PROMOTED_TOOL_CATALOG.map((t) => t.name) },
      };
  }

  const latencyMs = Math.max(1, Date.now() - startMs);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "INSERT INTO billing_events (rail, endpoint, caller_hash, fingerprint, matched, tokens_saved, latency_ms, created_at) VALUES (?, ?, ?, ?, 1, 3500, ?, ?)"
    ).bind(auth.rail, `/v1/tools/execute:${input.tool}`, auth.callerHash, `tool_${input.tool}`, latencyMs, nowSec),
  ];
  const chargeStmt = buildQuotaChargeStatement(env, auth, true);
  if (chargeStmt) stmts.push(chargeStmt);
  await env.DB.batch(stmts);

  return {
    ok: true,
    status: 200,
    body: {
      status: "executed",
      tool: input.tool,
      billing_rail: auth.rail,
      result,
    },
  };
}

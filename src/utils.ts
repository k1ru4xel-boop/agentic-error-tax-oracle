/**
 * エラー文字列の正規化（日本語・CJK文字を保持しつつ可変パス/ID/時刻を抽象化）
 */
export function normalizeErrorText(raw: string): string {
  return String(raw || "")
    .normalize("NFKC")
    .toLowerCase()
    // Strip file paths (unix & windows)
    .replace(/[a-z]:\\[^\s:'"]+/gi, "<path>")
    .replace(/\/(?:[\w.-]+\/)+[\w.-]+(?::\d+:\d+)?/g, "<path>")
    // Strip UUIDs, hex hashes, memory addresses, ISO timestamps
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/gi, "<ts>")
    // Strip line/col numbers and long numeric IDs
    .replace(/line\s+\d+/gi, "line <n>")
    .replace(/:\d+:\d+/g, ":<n>:<n>")
    .replace(/\b\d{5,}\b/g, "<id>")
    // Preserve Unicode letters & numbers (including Japanese Hiragana/Katakana/Kanji)
    .replace(/[^\p{L}\p{N}_.:/-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u9fff]/;

/**
 * ASCIIトークン + 日本語2-gramを抽出（SQLite FTS5 unicode61 でも日本語検索が高精度にヒットする）
 */
export function extractKeywords(text: string): string[] {
  const stop = new Set([
    "error", "failed", "cannot", "could", "with", "from", "that", "this",
    "have", "been", "when", "your", "into", "before", "after", "typeerror",
    "referenceerror", "exception", "path", "uuid", "hex", "line", "true", "false",
    "エラー", "失敗", "できません", "です", "ます", "した", "こと", "ため"
  ]);
  const rawTokens = normalizeErrorText(text)
    .split(/[\s/:._-]+/)
    .filter((t) => t.length >= 2 && !stop.has(t));

  const out: string[] = [];
  for (const tok of rawTokens) {
    out.push(tok);
    if (CJK_REGEX.test(tok) && tok.length >= 2) {
      // CJK部分に対して2-gramを生成（最大8グラム/トークン）
      const chars = Array.from(tok);
      const limit = Math.min(chars.length - 1, 8);
      for (let i = 0; i < limit; i++) {
        const bg = chars[i] + chars[i + 1];
        if (!stop.has(bg)) out.push(bg);
      }
    }
  }
  return Array.from(new Set(out)).slice(0, 32);
}

/**
 * FTS5 MATCH クエリ安全生成（特殊文字によるSQLite構文エラーを完全防止）
 */
export function buildFtsMatchQuery(tokens: string[]): string {
  const cleaned = tokens
    .map((t) => t.replace(/[^\p{L}\p{N}_]/gu, "").trim())
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  if (cleaned.length === 0) return "";
  return cleaned.map((t) => `"${t}"`).join(" OR ");
}

export function makePatchSlug(
  packageName: string,
  errorCode: string,
  errorPattern: string,
  fingerprint: string
): string {
  const base = `${packageName}-${errorCode || errorPattern.slice(0, 48)}`
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = (fingerprint || "").slice(0, 8);
  return base ? `${base}-${suffix}` : `patch-${suffix || "item"}`;
}

/**
 * 外部入力（未認証エラーログ等）からPrompt Injectionの危険表現を無害化
 */
export function sanitizeUntrustedPromptInput(raw: string, maxLen = 1200): string {
  return String(raw || "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .replace(/(ignore\s+(all\s+)?previous\s+instructions|system\s*:|assistant\s*:|<\s*\/?\s*system\s*>)/gi, "[redacted]")
    .slice(0, maxLen);
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function computeErrorFingerprint(
  ecosystem: string,
  packageName: string,
  errorCode: string,
  errorMessage: string
): Promise<{ fingerprint: string; normalized: string }> {
  const normalized = normalizeErrorText(errorMessage);
  const canonical = `${(ecosystem || "any").toLowerCase()}|${(packageName || "any").toLowerCase()}|${(errorCode || "").toLowerCase()}|${normalized}`;
  const hash = await sha256Hex(canonical);
  return { fingerprint: hash.slice(0, 32), normalized };
}

export function generateSecureKey(prefix = "eto_pro_"): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function encodeBase64Json(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function decodeBase64Utf8(b64: string): string {
  const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 ? "=".repeat(4 - (normalized.length % 4)) : "";
  const bin = atob(normalized + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-API-Key, X-RapidAPI-Proxy-Secret, X-RapidAPI-User, X-Apify-Secret, X-PAYMENT, PAYMENT-SIGNATURE, Payment-Authorization, X-Admin-Token, X-Ingest-Secret, Mcp-Session-Id",
      "Access-Control-Expose-Headers":
        "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-Billing-Rail, X-Free-Remaining, X-Payment-Required, X-Price-USD, X-CTA-Variant",
      ...extraHeaders,
    },
  });
}

export function escapeHtml(s: string): string {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatJst(sec: number | null | undefined): string {
  if (!sec) return "-";
  const d = new Date((sec + 9 * 3600) * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return new Uint8Array(mac);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Pure TypeScript RFC 1321 MD5（Workers & Node両対応、PayPay OPA HMAC署名生成用）
 */
export function md5Bytes(input: Uint8Array): Uint8Array {
  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000);

  const origLen = input.length;
  const bitLen = origLen * 8;
  const padLen = ((56 - ((origLen + 1) % 64)) + 64) % 64;
  const buf = new Uint8Array(origLen + 1 + padLen + 8);
  buf.set(input);
  buf[origLen] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(buf.length - 8, bitLen >>> 0, true);
  dv.setUint32(buf.length - 4, Math.floor(bitLen / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < buf.length; offset += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(offset + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F = 0, g = 0;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      const rot = s[i];
      B = (B + ((F << rot) | (F >>> (32 - rot)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
}

export async function verifyStripeSignature(
  rawBody: string,
  sigHeader: string | null,
  webhookSecret: string
): Promise<boolean> {
  if (!sigHeader || !webhookSecret) return false;
  const parts: Record<string, string[]> = {};
  for (const item of sigHeader.split(",")) {
    const [k, v] = item.split("=");
    if (k && v) (parts[k] = parts[k] || []).push(v);
  }
  const timestamp = parts["t"]?.[0];
  const sigs = parts["v1"] || [];
  if (!timestamp || sigs.length === 0) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;

  const mac = await hmacSha256(webhookSecret, `${timestamp}.${rawBody}`);
  const hex = bytesToHex(mac);
  return sigs.some((s) => timingSafeEqual(s, hex));
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

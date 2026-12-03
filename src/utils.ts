export function normalizeErrorText(raw: string): string {
  return String(raw || "")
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
    // Collapse punctuation & whitespace
    .replace(/[^a-z0-9_.:/-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

export function extractKeywords(text: string): string[] {
  const stop = new Set([
    "error", "failed", "cannot", "could", "with", "from", "that", "this",
    "have", "been", "when", "your", "into", "before", "after", "typeerror",
    "referenceerror", "exception", "path", "uuid", "hex", "line", "true", "false"
  ]);
  const tokens = normalizeErrorText(text)
    .split(/[\s/:._-]+/)
    .filter((t) => t.length >= 2 && !stop.has(t));
  return Array.from(new Set(tokens)).slice(0, 24);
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

export function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, X-API-Key, X-RapidAPI-Proxy-Secret, X-Apify-Secret, X-PAYMENT, X-Admin-Token",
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

export function formatJst(sec: number | null): string {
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

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
  const hex = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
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

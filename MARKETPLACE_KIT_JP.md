# 課金・集客レール コピペ設定キット（所要時間 合計5〜10分）

デプロイ時に生成された `.oracle-credentials.txt` の値を当てはめて、そのまま各ストアへコピペしてください。

---

## 1. Stripe 直接課金（即時キー画面＋自動継続課金）

### A. 商品・Payment Link 設定
- **商品名**: `ErrorTax Oracle Pro API Key (50,000 calls/month)`
- **価格**: 月額 `$19.00` または `¥2,980 / 月`（サブスクリプション）
- **支払い完了後ページ（リダイレクトURL）**:
  ```text
  <PUBLIC_BASE_URL>/v1/checkout/success?session_id={CHECKOUT_SESSION_ID}
  ```

### B. Webhook 設定
- **エンドポイントURL**:
  ```text
  <PUBLIC_BASE_URL>/webhook/stripe
  ```
- **リッスンするイベント（3つだけ選択）**:
  - `checkout.session.completed`
  - `invoice.payment_succeeded`
  - `customer.subscription.deleted`

---

## 2. RapidAPI Studio（集客・課金・口座振込の全自動化）

- **OpenAPI インポートURL**: `<PUBLIC_BASE_URL>/openapi.json`
- **API Project Name**: `ErrorTax Oracle — AI Agent Error Patch & JP M2M Tools`
- **Category**: `Developer Tools` / `Artificial Intelligence`
- **Short Description（コピペ用）**:
  ```text
  Deterministic verified fix patches for Next.js, React 19, Cloudflare, Stripe, Supabase, MCP SDK, and Japanese APIs (PayPay OPA, LINE, freee, kintone, NTA Invoice, Zengin). Eliminates LLM retry loops in <15ms.
  ```
- **Security / Proxy Secret**:
  - Header Name: `X-RapidAPI-Proxy-Secret`
  - Value: `.oracle-credentials.txt` の `RAPIDAPI_PROXY_SECRET`
- **推奨プラン設計（Monetizeタブ）**:
  - `BASIC`（無料）: `20 req / month`
  - `PRO`: `$9.99 / month`（`1,000 req / month`, 超過 `$0.02 / req`）
  - `ULTRA`: `$49.00 / month`（`10,000 req / month`, 超過 `$0.01 / req`）
  - `MEGA`: `$199.00 / month`（`100,000 req / month`）

---

## 3. Apify Store（Pay-Per-Event 従量課金）

- **デプロイ元フォルダ**: `apify-actor/`
- **環境変数**:
  - `ORACLE_URL`: `<PUBLIC_BASE_URL>`
  - `APIFY_PROXY_SECRET`: `.oracle-credentials.txt` の `APIFY_PROXY_SECRET`
- **Pay-Per-Event 設定**:
  - Event name: `oracle-resolution`
  - Price per event: `$0.03`

---

## 4. MCP ディレクトリ（AIエージェント自動発見）

Smithery / Glama / `awesome-mcp-servers` 登録用 JSON：
```json
{
  "name": "agentic-error-tax-oracle",
  "description": "Deterministic verified code-patch oracle & Japanese business/API M2M execution tools (Invoice T+13 check digit, PayPay HMAC, LINE sig, freee/kintone fixes). No-Cure-No-Pay.",
  "url": "<PUBLIC_BASE_URL>/mcp",
  "discovery": "<PUBLIC_BASE_URL>/.well-known/mcp.json",
  "transport": "streamable-http"
}
```

---

## 5. Google Search Console（pSEO自動インデックス）

- **サイトマップ送信URL**:
  ```text
  <PUBLIC_BASE_URL>/sitemap.xml
  ```
  ※ 初期35件＋毎日Cronで増殖する `/fixes/{ecosystem}/{slug}` ページが自動クロール対象になります。

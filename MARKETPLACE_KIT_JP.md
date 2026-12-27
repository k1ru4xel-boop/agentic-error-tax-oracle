# 課金・集客レール コピペ設定キット（全レール対応版）

本番環境: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev`

---

## 1. Stripe 直接課金（最優先：ゆうちょ銀行直入金可・手数料約3.6%）

### 方法A：Workers 動的チェックアウト（推奨・設定最小）
Cloudflare Workers の Secrets に以下を登録するだけで、`GET /v1/checkout/start?plan=pro` と `GET /v1/checkout/start?plan=credits`（月額 ¥2,980 / \$19、および買い切り ¥1,500 / \$9）が自動有効化され、トップページに購入ボタンが出現します。
- `STRIPE_SECRET_KEY`: Stripe Dashboard → Developers → API keys (`sk_live_...` または制限キー)
- `STRIPE_WEBHOOK_SECRET`: Webhook エンドポイント `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/webhook/stripe` の署名シークレット (`whsec_...`)
  - 購読イベント: `checkout.session.completed`, `invoice.payment_succeeded`, `customer.subscription.deleted`

### 方法B：ワンコマンド自動作成ウィザード（Payment Link 自動生成含む）
ローカル等で以下を1回実行すると、Stripe上の商品・月額プラン・500回クレジットパック・リダイレクトURL付き Payment Link・Webhook すべてを自動作成し、`wrangler.toml` へ書き戻します。
```bash
STRIPE_SECRET_KEY=sk_live_... npm run setup:rails
```

> **ゆうちょ銀行のStripe登録ポイント**: Stripe 入金口座設定では通帳の「記号・番号」ではなく、ゆうちょ公式の **「他金融機関からの振込用（店名・預金種目・7桁口座番号）」** を入力してください。

---

## 2. Apify Store（第2優先：PayPal回避＆Wise出金 \$20〜・AI開発者集客）

すでに `apify-actor/` に完全な Store 提出用ファイル一式（`.actor/actor.json`, `input_schema.json`, `dataset_schema.json`, `output_schema.json`, `pay_per_event.json`, `README.md`）を同梱済みです。

1. Apify Console → Actors → **Create new** → **Git repository** を選択
2. Repository URL: `https://github.com/k1ru4xel-boop/agentic-error-tax-oracle`（Subdirectory / Root folder: `apify-actor`）
3. 環境変数設定:
   - `ORACLE_URL`: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev`
   - `APIFY_PROXY_SECRET`: Cloudflare の `.oracle-credentials.txt` / Secrets に登録した `APIFY_PROXY_SECRET`
4. Monetization → **Pay per event**:
   - Event name: `oracle-resolution`
   - Price: `\$0.03`（解決またはツール実行成功時のみ課金）
5. Payout settings → **Wise**（最低 \$20）を選択し、Wise 内で日本円両替してゆうちょ「振込用口座」へ出金
6. 公開された Apify Actor URL を `wrangler.toml` の `APIFY_ACTOR_URL` に記入

---

## 3. x402（v1 & v2 Base USDC 自律決済・設定1行）

- **No-Cure-No-Pay 遅延決済対応済み**: `verify` だけ先に通し、**パッチ解決またはツール実行が成功した時のみ `settle`** します。キャッシュミスでは課金されません。
- 対応ヘッダ: `PAYMENT-SIGNATURE` (x402 v2) / `X-PAYMENT` (x402 v1)
- ディスカバリー: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/.well-known/x402`
- 有効化方法: `wrangler.toml` の `X402_PAY_TO_ADDRESS` に Base 受取ウォレット（`0x...`）を1行記入（Stripe の Base USDC 受取アドレスを入れると Stripe 残高に直接入ります）

---

## 4. RapidAPI Studio（既存設定済み・検索窓口）

- OpenAPI URL: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/openapi.json`
- Header: `X-RapidAPI-Proxy-Secret`

---

## 5. 無料 MCP ディレクトリ登録（Glama / Official MCP Registry / Smithery / mcp.so）

以下のマニフェスト・エンドポイントはすべて実装済みです（公開リポジトリへプッシュ後すぐに登録可能）：

1. **Glama (`https://glama.ai/mcp/servers`)**
   - リポジトリ直下の `glama.json` ＆ Worker の `/.well-known/glama.json` で所有者認証（`k1ru4xel-boop`）に対応済み
   - MCP URL: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/mcp`
2. **Official MCP Registry (`https://registry.modelcontextprotocol.io`)**
   - リポジトリ直下の `server.json` が 2025-12-11 スキーマ（Remote `streamable-http`）に準拠済み
   ```bash
   mcp-publisher validate
   mcp-publisher login github
   mcp-publisher publish
   ```
3. **Smithery (`https://smithery.ai`)**
   - `smithery.yaml` 配置済み（Add Server → URL: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/mcp`）
4. **Google Search Console (pSEO)**
   - Sitemap: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/sitemap.xml`

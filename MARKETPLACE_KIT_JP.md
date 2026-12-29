# 課金・集客レール コピペ設定キット（全レール対応版）

本番環境: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev`

---

## 1. Stripe 直接課金（最優先：ゆうちょ銀行直入金可・手数料約3.6%）

- **特商法＆利用規約ページ公開済み**: `/tokushoho` と `/terms` が自動公開されているため、Stripe 本番審査のサイトURL確認にも対応できます（表示名・連絡先を変更したい場合は GitHub Secrets の `TOKUSHOHO_SELLER` / `TOKUSHOHO_EMAIL` 等を設定可能）。
- **最短設定（GitHub Actions 自動同期）**:
  1. Stripe 本番審査通過後、GitHub リポジトリの `Settings → Secrets and variables → Actions` に `STRIPE_SECRET_KEY`（`sk_live_...`）を登録
  2. GitHub Actions の **Configure & Sync Paid Rails** を実行（または「Stripeキー入れた」とチャットで連絡）すると、**Webhook 作成・`STRIPE_WEBHOOK_SECRET` 取得・Cloudflare への登録・テストまで全自動**で完了します（`/v1/checkout/start?plan=pro|credits` が即時有効化）。

> **ゆうちょ銀行のStripe登録ポイント**: Stripe 入金口座設定では通帳の「記号・番号」ではなく、ゆうちょ公式の **「他金融機関からの振込用（店名・預金種目・7桁口座番号）」** を入力してください。

---

## 2. Apify Store（第2優先：PayPal回避＆Wise出金 \$20〜・AI開発者集客）

`apify-actor/` に Store 提出用ファイル一式（`.actor/*`）を同梱済みです。手動でリポジトリ連携や秘密キー生成を行う必要はありません。

1. Apify Console → `Settings → API & Integrations` から **Personal API Token** をコピー
2. GitHub リポジトリの Secrets に `APIFY_TOKEN` を登録して **Configure & Sync Paid Rails** を実行すると、**`APIFY_PROXY_SECRET` の自動生成＆Cloudflare同期・Actor作成・環境変数注入・クラウドビルド・`APIFY_ACTOR_URL` 本番反映**まで自動完了します。
3. 最後に Apify Console 上で Monetization（Pay per event: `oracle-resolution` = `\$0.03`）と Payout（**Wise** 経由で日本円→ゆうちょ出金）を有効化して Publish してください。

---

## 3. x402（v1 & v2 Base USDC 自律決済・設定1行）

- **No-Cure-No-Pay 遅延決済対応済み**: `verify` だけ先に通し、**パッチ解決またはツール実行が成功した時のみ `settle`** します。キャッシュミスでは課金されません。
- 対応ヘッダ: `PAYMENT-SIGNATURE` (x402 v2) / `X-PAYMENT` (x402 v1)
- ディスカバリー: `https://agentic-error-tax-oracle.aros-k1ru4xel.workers.dev/.well-known/x402`
- 有効化方法: GitHub Secrets の `X402_PAY_TO_ADDRESS`（または Cloudflare Secrets / `wrangler.toml`）に **Base 対応 EVM ウォレットアドレス（`0x...`、Coinbase Wallet / MetaMask 等）** を登録するだけで即時有効化されます（日本の Stripe アカウントでは米国向け Crypto 残高受取が利用できないため、ご自身の EVM ウォレットをご利用ください）。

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

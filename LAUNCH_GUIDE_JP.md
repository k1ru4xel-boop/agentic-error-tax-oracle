# 本番稼働・利益スケール対応ガイド（v2.0）

このパッケージは、**No-Cure-No-Pay課金・FTS5高速検索・日本語エラー正規化・pSEO自動増殖・自動淘汰/昇格・日本特化M2M実行ツール**を備えた本番仕様の **ErrorTax Oracle v2.0** です。

---

## A. すでにv1を稼働中の場合（無停止アップグレード：所要 2分）

既存の `error_patches`・`api_keys`・`unknown_error_queue` を一切消さずに v2.0 スキーマへ移行し、デプロイします。

```bash
npm install
npm run upgrade
```

> `npm run upgrade` は自動で `scripts/migrate-db.mjs`（安全カラム追加＋FTS5構築）→ 型チェック → `wrangler deploy` を実行します。

---

## B. 新規で本番起動する場合（所要 5分）

```bash
npm install
npm run setup
```

自動で完了すること：
- Cloudflare Workers＆6時間ごとの自動採取＋進化淘汰Cron設定
- Cloudflare D1作成・FTS5インデックス構築・初期検証済みパッチ20種投入
- シークレット自動生成（`.oracle-credentials.txt` へ保存）

---

## C. 利益回収・集客レールの本番接続（重要）

### 1. Stripe 直接課金（APIキー即時表示＋自動メール送信＋月次リセット）
Stripe Dashboard で Payment Link を作成し、以下を設定してください：
1. **支払い完了後のリダイレクトURL（必須）**:
   `https://<あなたのURL>/v1/checkout/success?session_id={CHECKOUT_SESSION_ID}`
   → 購入直後に画面へ `eto_pro_...` APIキーとMCP設定JSONが即時表示されます。
2. **Webhook エンドポイント**:
   URL: `https://<あなたのURL>/webhook/stripe`
   購読イベント:
   - `checkout.session.completed`（初回キー自動発行）
   - `invoice.payment_succeeded`（毎月の更新時に `usage_count` を自動リセット）
   - `customer.subscription.deleted`（解約時にキーを自動停止）
3. **シークレット登録**:
   - `npx wrangler secret put STRIPE_WEBHOOK_SECRET`
   - （推奨）`npx wrangler secret put STRIPE_SECRET_KEY`（Webhook到着前の画面表示フォールバック用）
   - （任意）`npx wrangler secret put RESEND_API_KEY`（購入者メールへキー自動送信）

### 2. RapidAPI Studio（検索・決済・口座振込の全自動化）
1. OpenAPIインポートURL: `https://<あなたのURL>/openapi.json`（`/v1/resolve` と `/v1/tools/execute` が自動取込されます）
2. Security: `X-RapidAPI-Proxy-Secret` に `.oracle-credentials.txt` の `RAPIDAPI_PROXY_SECRET` を設定
3. `wrangler.toml` の `RAPIDAPI_LISTING_URL` に公開URLを記入

### 3. Apify Store（Pay-Per-Event 解決成功時のみ従量課金）
1. `apify-actor/` をデプロイし、環境変数 `ORACLE_URL` と `APIFY_PROXY_SECRET` を設定
2. Pay-Per-Event のイベント名を `oracle-resolution`（$0.03）に設定

### 4. Programmatic SEO ＆ MCP 自動流入
1. **Google Search Console** に `https://<あなたのURL>/sitemap.xml` を登録（D1にパッチが追加されるたびに `/fixes/{eco}/{slug}` が自動公開されます）
2. **MCPディレクトリ**（Smithery / Glama / `awesome-mcp-servers`）へ `https://<あなたのURL>/mcp` と `https://<あなたのURL>/.well-known/mcp.json` を登録

### 5. x402（自律エージェント直接USDC決済）
`wrangler.toml` に受取アドレス `X402_PAY_TO_ADDRESS` を記入すると、`X-PAYMENT` ヘッダによる自動課金検証（Facilitator検証＋リプレイ防止）が有効になります。

---

## D. 運用時の確認コマンド

```bash
# ローカル型チェック
npm run typecheck

# 統合テストスイート実行（D1/FTS5/全課金レール/日本語正規化/JPツール/淘汰ループ）
npm test

# 既存本番D1の安全なマイグレーションのみ再実行
npm run db:migrate:remote
```

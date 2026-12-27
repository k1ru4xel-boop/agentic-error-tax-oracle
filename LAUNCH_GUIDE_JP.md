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

## C. 利益回収・集客レールの本番接続（全レール対応）

### 1. Stripe 直接課金（Pro月額＋クレジットパック＋即時キー＋Billing Portal＋ゆうちょ直入金）
**最短手順（動的 Checkout）**: Cloudflare Workers Secrets に以下2つを登録するだけで、`/` と `/v1/checkout/start?plan=pro|credits` が即稼働します（`STRIPE_PAYMENT_LINK` 手動作成不要）。
- `npx wrangler secret put STRIPE_SECRET_KEY`
- `npx wrangler secret put STRIPE_WEBHOOK_SECRET`（Webhook URL: `https://<あなたのURL>/webhook/stripe`、イベント: `checkout.session.completed`, `invoice.payment_succeeded`, `customer.subscription.deleted`）
- 任意：`npx wrangler secret put RESEND_API_KEY`（購入者メールへキー自動送信）

> Payment Link を Stripe 上に自動生成したい場合は `STRIPE_SECRET_KEY=sk_live_... npm run setup:rails` を実行すると自動生成＋`wrangler.toml` 反映まで完了します。

### 2. RapidAPI Studio（検索窓口・既存接続済み）
1. OpenAPIインポートURL: `https://<あなたのURL>/openapi.json`
2. Security: `X-RapidAPI-Proxy-Secret` に `.oracle-credentials.txt` の `RAPIDAPI_PROXY_SECRET` を設定
3. `wrangler.toml` の `RAPIDAPI_LISTING_URL` に公開URLを記入

### 3. Apify Store（Pay-Per-Event 解決成功時のみ従量課金・Wise \$20〜出金対応）
1. `apify-actor/`（`.actor/input_schema.json` / `dataset_schema.json` / `output_schema.json` / `pay_per_event.json` 同梱済み）を GitHub 連携または `apify push` でビルドし、環境変数 `ORACLE_URL` と `APIFY_PROXY_SECRET` を設定
2. Pay-Per-Event のイベント名を `oracle-resolution`（\$0.03）に設定
3. `wrangler.toml` の `APIFY_ACTOR_URL` に公開URLを記入

### 4. Programmatic SEO ＆ MCP ディレクトリ自動流入
1. **Google Search Console** に `https://<あなたのURL>/sitemap.xml` を登録
2. **Glama / Official MCP Registry / Smithery** 用の `glama.json` / `server.json` / `smithery.yaml` と `/.well-known/mcp/server-card.json` / `/.well-known/mcp.json` / `/.well-known/mcp` を同梱・公開済み

### 5. x402（v1 & v2 自律エージェント Base USDC 直接決済・No-Cure-No-Pay）
`wrangler.toml` に受取アドレス `X402_PAY_TO_ADDRESS` を記入すると、`PAYMENT-SIGNATURE` (v2) および `X-PAYMENT` (v1) と `/.well-known/x402` が有効になり、解決成功時のみ `/settle` されます。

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

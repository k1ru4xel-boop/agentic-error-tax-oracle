# 完全無人稼働＆銀行自動着金レール接続ガイド（初期費用 0円）

このパッケージは、**「集客ゼロ・営業ゼロ・請求ゼロ」**で稼働する **AIトークン裁定型・エラー税自動徴収オラクル** の本番実装です。

---

## STEP 1：本番エンジンを完全無料で起動する（所要 5分）

Node.js（v18以上）が入ったPCで解凍フォルダを開き、以下を実行します。

```bash
npm install
npm run setup
```

自動で完了すること：
- Cloudflare Workers（無料枠）へのデプロイ＆6時間ごとの自動巡回Cron設定
- Cloudflare D1（無料枠）の作成・テーブル構築・**初期検証済みパッチ20種（Next.js 15 / React 19 / Cloudflare / Stripe / Pydantic v2 / FastAPI / LINE / 楽天 / PayPay / jGrants等）**の即時投入
- RapidAPI / Apify / GitHub Actions / 管理画面用の暗号化シークレット自動生成（`.oracle-credentials.txt` へ出力）
- 本番疎通テスト

---

## STEP 2：銀行口座への「自動集客・自動課金・自動出金レール」を接続する（所要 10分）

人間へ営業する代わりに、**すでに世界中の開発者・AIエージェントが検索して自動課金している既存マーケットプレイス**へ1回だけ登録します。

### レールA：RapidAPI Studio（最優先・集客〜銀行振込まで完全無人）
1. [RapidAPI Provider Studio](https://rapidapi.com/studio) で無料アカウントを作成し、「Add API Project」→ **OpenAPIインポート** を選択。
2. `.oracle-credentials.txt` の `OPENAPI_IMPORT_URL`（`https://<あなたのURL>/openapi.json`）を貼り付けてインポート（全エンドポイントが自動生成されます）。
3. Settings → **Firewall / Security** で、`X-RapidAPI-Proxy-Secret` に `.oracle-credentials.txt` の `RAPIDAPI_PROXY_SECRET` を設定（これでRapidAPI課金経由のみ自動通過し、直接アクセスは無料枠超過でHTTP 402になります）。
4. Monetize タブでプラン設定（例：Basic 無料月20回 / Pro 月額$9.99 500回＋超過$0.03/回 / Ultra 月額$49 5,000回）。
5. Payout Settings に日本の銀行口座（またはPayPal/Wise）を登録し、APIを **Public** に公開。
   - **これ以降、検索・決済・請求・月末の口座振込まですべてRapidAPIが自動処理します。**

### レールB：Apify Store（Pay-Per-Event 従量自動課金）
1. 同梱の `apify-actor/` フォルダを [Apify Console](https://console.apify.com/) へアップロード（またはGitHub連携）。
2. Actor環境変数に `ORACLE_URL` と `APIFY_PROXY_SECRET` を設定。
3. Store公開時に **Pay-Per-Event（1解決あたり $0.03）** を選択し、出金先口座を登録。

### レールC：MCPディレクトリ登録（AIエージェント直接発見レール）
- 公開URLの `https://<あなたのURL>/mcp` と `/.well-known/mcp.json` を、GitHubの `awesome-mcp-servers`・Smithery・Glama等の無料MCPディレクトリへ1回登録しておくと、Claude / Cursor / 自律エージェントがエラー解決ツールとして自動発見します。
- 無料お試し枠（1日5回）を超えると自動で **HTTP 402 Payment Required**（RapidAPI / Stripe / x402決済先URL入りJSON）を返却します。

---

## STEP 3：自己増殖ディープ・ハーベスターを無人で回す（任意・無料）

本フォルダをあなたのGitHubリポジトリ（PublicならGitHub Actions完全無料）へPushし、リポジトリの **Settings → Secrets and variables → Actions** に以下3つを登録します。

- `ORACLE_URL`（`.oracle-credentials.txt` の `PUBLIC_BASE_URL`）
- `INGEST_SECRET`（`.oracle-credentials.txt` の `INGEST_SECRET`）
- `GEMINI_API_KEY`（Google AI Studioの無料APIキー）

これで毎日JST 12:00にGitHub Actionsが自動起動し、**「他人のAIが叩いて未解決だったエラー需要キュー」と「主要OSSの最新リリース破壊的変更」を無人で解決・検証してD1へ蓄積**し続けます。

---

## 利益が出てからの有料移行基準

- **月間売上 0円〜3万円：** 完全無料枠（Cloudflare Workers Free + D1 Free + GitHub Actions Free + Gemini Free）のまま **固定費0円** で運用。
- **月間売上 3万円突破・日次アクセス急増時：** Cloudflare Workers Paid（月5ドル）へアップグレードし、リクエスト上限とD1容量を拡張。

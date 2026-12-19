# 公開前チェック（launch_checker）

個人開発者向けの「公開前チェックツール」です。URL を1つ入れるだけで、Web アプリやサイトを公開する前に確認したい不足を、日本語で一覧表示します。

- フロントエンド：フレームワークなしの HTML / CSS / JavaScript（`public/`）
- チェック API：Cloudflare Workers（`src/`）
- 配信：Cloudflare Workers（Static Assets で `public/` を配信し、`/api/*` だけ Worker のコードで処理）

## チェックする項目

| 区分 | 項目 |
| --- | --- |
| 基本 | HTTPS で表示できるか・ステータスコード / viewport / lang 属性 / favicon |
| 検索・SNS共有 | title / meta description / OGP（og:title, og:description, og:image） / noindex の残り忘れ |
| 信頼性 | プライバシーポリシー・利用規約（免責事項）・問い合わせ先（contact / mailto）へのリンク |
| クローラー向け | robots.txt（`Disallow: /` の検出・Sitemap 行）/ sitemap.xml |
| 広告・解析 | AdSense のコード / ads.txt（ルートドメイン、google.com 行、ページの pub- ID との一致）/ アクセス解析（gtag など） |

判定は **OK / 要確認 / 不足** の3段階で、OK=1点・要確認=0.5点・不足=0点の平均を 100 点満点のスコアにしています。各項目に改善ヒントを表示します。

- チェック対象がサブドメイン（例：`blog.example.com`）の場合は、ルートドメイン（`example.com`）の `ads.txt` も確認します。`github.io`・`pages.dev`・`netlify.app` などのホスティングは、サブドメインをそのまま設置場所として扱います（`src/domain.js`）。
- SPA で存在しないパスにも `index.html` を返すサイトでは、HTML が返ってきた `robots.txt` / `ads.txt` は「ない」と判定します。
- JavaScript で後から描画される内容は確認できません（最初に返される HTML だけを見ています）。

結果の共有用 URL は `/?url=<チェック対象のURL>` です。このURLを開くと同じチェックを実行します。

## ローカルで動かす

Node.js 18 以上が必要です。

```sh
npm install
npm run dev          # = npx wrangler dev
```

`http://localhost:8787` を開き、URL を入力して「チェックする」を押します。

API を直接呼ぶ場合：

```sh
curl "http://localhost:8787/api/check?url=https://example.com/"
# SSRF 対策の確認（どれも 400 が返ります）
curl "http://localhost:8787/api/check?url=https://127.0.0.1/"
curl "http://localhost:8787/api/check?url=https://169.254.169.254/latest/meta-data/"
curl "http://localhost:8787/api/check?url=http://example.com/"
```

テスト（Node.js 標準のテストランナー。依存パッケージなし）：

```sh
npm test
```

## API

`GET /api/check?url=https://…`

- 200：チェック結果（`score`、`counts`、`items[]`（`id` / `category` / `label` / `status` / `summary` / `hint` / `details`）、`notes[]`）
- 400：URL が不正・https 以外・SSRF 対策で拒否（`{ "error": "…", "code": "…" }`）
- 502：チェック対象に接続できない・タイムアウト・リダイレクトが多すぎる など
- 429：同じ IP から 60 秒に 10 回を超えて実行した（Workers Rate Limiting。`wrangler.toml` の `[[ratelimits]]` で変更可）

## セキュリティ（SSRF 対策）

チェック API はユーザーが指定した URL にサーバーからアクセスするため、次の対策を入れています（`src/ssrf.js`）。

- `https:` のみ許可。ポートは 443 のみ。URL 内のユーザー名・パスワードは拒否
- `localhost`・`*.local`・`*.internal`・`metadata.google.internal` などのホスト名を拒否
- IP アドレスで指定された場合と、DNS over HTTPS（Cloudflare）で引いた A / AAAA レコードの**すべて**を確認し、プライベート（10/8・172.16/12・192.168/16・fc00::/7）、ループバック、リンクローカル（169.254/16・fe80::/10、メタデータ IP 169.254.169.254 / fd00:ec2::254 を含む）、CGNAT、マルチキャスト、予約済み、IPv4 射影・NAT64・6to4 に埋め込まれた内部アドレスを拒否（`0x7f.1` などの表記ゆれも URL の正規化後に判定）
- リダイレクトは自動では追わず、1回ごとに上の検証をやり直す（最大 5 回。https 以外への転送は拒否）
- 1リクエスト 8 秒のタイムアウト、レスポンスは HTML 2MB・テキスト 512KB・favicon 64KB までで打ち切り、1回のチェックでの外部リクエストは 40 件まで
- 取得したページの内容はそのまま返さず、判定結果だけを返す
- `/api/check` は同じ IP から 60 秒あたり 10 回まで（超えると 429）。外部サイトへの連続アクセスの踏み台にならないようにするため

DNS の確認と実際の接続の間に名前解決の結果が変わる（DNS リバインディング）可能性は残りますが、Cloudflare Workers の実行環境からはプライベートネットワークに到達できないため、本番では二重の防御になります。

## ファイル構成

```
wrangler.toml        Workers の設定（assets = public/、/api/* は Worker が先に処理）
src/worker.js        ルーティングと API のレスポンス
src/ssrf.js          URL 検証・DNS 確認・安全な fetch（リダイレクト・タイムアウト・サイズ上限）
src/checks.js        各チェック項目の判定と改善ヒント
src/html.js          軽量な HTML パーサー（正規表現でタグと属性を抽出）
src/domain.js        ads.txt 用のルートドメイン推定
public/              画面（index.html / style.css / app.js）、プライバシーポリシー、利用規約・免責事項
public/_headers      静的ファイルのセキュリティヘッダー（CSP など）
test/                node:test によるテスト
```

## 公開時にやること（このリポジトリではデプロイしていません）

- `npx wrangler deploy` でデプロイし、必要ならカスタムドメインを設定
- 公開 URL が決まったら `public/index.html` に `og:image`（絶対 URL）と `og:url` を追加し、`public/robots.txt` に `Sitemap:` を追記
- アクセス解析や広告を入れる場合は `public/privacy.html` を更新

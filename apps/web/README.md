# apps/web

`file-checker` の画面。React + Vite + TypeScript。S3 と CloudFront で配信する。

## 準備

```sh
pnpm install
```

## ビルドとテスト

```sh
pnpm typecheck   # 型の確認
pnpm test        # 単体テスト(PKCE、トークンの期限、API のエラーの文、偽物の API での画面の表示)
pnpm build       # dist/ に成果物を出す
```

## 手元で動かす

### AWS なしで試す(偽物の API)

```sh
pnpm dev:mock                      # http://localhost:5173
VITE_MOCK=not_invited pnpm dev     # 「招待されていない」画面を試す
VITE_MOCK=cost_stopped pnpm dev    # 今月の費用の上限で、新しい指示が止まっている状態を試す
VITE_MOCK=user_cost_stopped pnpm dev   # 自分が使える費用の上限で、止まっている状態を試す
```

メモリ上の偽物の API(`src/api/mock.ts`)で動く。ログインのボタンを押すと、その場でログイン済みになる。
送った指示は、2 秒で「実行中」、7 秒で「完了」になる。偽物は、本番のビルドには入らない。

### 本物の API につなぐ

API は、画面と同じオリジンの `/api` にある(CloudFront の後ろ)。手元の画面から呼ぶには、Vite の中継を使う(CORS は使わない)。

1. `public/config.json` を作る(git では管理しない)。値は `infra/` で `terraform output` から取る。`apiUrl` は `"/api"` のままにする。

   ```sh
   cd ../../infra
   jq -n \
     --arg cognitoDomain "$(terraform output -raw google_javascript_origin)" \
     --arg userPoolId "$(terraform output -raw user_pool_id)" \
     --arg clientId "$(terraform output -raw user_pool_client_id)" \
     '{region: "ap-northeast-1", apiUrl: "/api", cognitoDomain: $cognitoDomain, userPoolId: $userPoolId, clientId: $clientId,
       redirectUri: "http://localhost:5173/callback", logoutUri: "http://localhost:5173"}' \
     > ../apps/web/public/config.json
   ```

   配備先の `https://<CloudFront のドメイン>/config.json` を、そのまま `public/config.json` に保存してもよい。
   `pnpm dev` のときは、`redirectUri` と `logoutUri` を、開いているオリジン(`http://localhost:5173`)に置き換える。

2. 中継先を `.env.local` に書く(任意の設定。書かなければ、中継しない)。

   ```sh
   echo "API_PROXY_TARGET=$(cd ../../infra && terraform output -raw web_url)" > .env.local
   ```

   `vite.config.ts` が、`/api` へのリクエストを、この CloudFront のオリジンへ中継する。

3. `pnpm dev` で開く。ポートは 5173 に固定している(Cognito に登録したコールバックと合わせるため)。

## 配備

`config.json` は Terraform が S3 に置くので、消さないように除外する。

```sh
pnpm build
aws s3 sync dist "s3://$(cd ../../infra && terraform output -raw web_bucket)" --delete --exclude config.json
aws cloudfront create-invalidation \
  --distribution-id "$(cd ../../infra && terraform output -raw web_distribution_id)" --paths '/*'
```

## しくみ

- 起動時に `/config.json` を読む。秘密の値は入っていない
- ログインは、Cognito のマネージドログインに対する認可コード + PKCE(`src/auth/`)。ライブラリは使わず、Web Crypto で作る。`state` が一致しない応答は受け取らない
- トークンは sessionStorage に置く。API を呼ぶ前に、期限の 60 秒前を過ぎていれば更新する。API が 401 を返したら、更新して一度だけやり直す
- API は同じオリジンの `/api` を呼ぶ(`src/api/http.ts`)。ID トークンは `X-Id-Token` で送る。`Authorization` は、CloudFront が自分の署名に置き換えるので使わない
- GET と HEAD 以外では、本文の SHA-256(小文字の 16 進。本文がなければ空の文字列のもの)を `x-amz-content-sha256` で送る。本文は一度だけ文字列にし、そのバイト列を、ハッシュの計算と送信の両方に使う。S3 への署名付き POST には、何も足さない
- エラーのコードは、日本語の文に直す(`src/api/errors.ts`)
- 実行待ちか実行中の指示がある間、3 秒ごとにスレッドを読み直す。API の手前(CloudFront と WAF)で制限された間(本文が JSON でない 403 / 429)は、間隔を倍に延ばし(30 秒まで)、成功したら 3 秒に戻す
- 本文が JSON でない 403 / 429 は、権限のエラーではなく「アクセスが集中しているか、一時的に制限されています」と伝える。API が返す 403 / 429 は、必ず JSON の `error` を持つ前提である
- `/me` の `usage.monthlyCostStopped`(全体)か `usage.userCostStopped`(自分だけ)が true の間、一覧とスレッドの上に案内を出し、指示の送信だけを止める(見る、ファイル、共有、削除はそのまま)。両方が true なら、全体の案内だけを出す。金額は表示しない
- 結果と指示は、文字としてだけ表示する(HTML にしない)
- ファイルの種類・大きさ・数、指示の回数の上限は、画面でも先に確かめる(`src/limits.ts`)。正はサーバーの設定で、値を変えるときはここも直す

## 確かめていないこと

- **実機での動作すべて。** Cognito でのログイン、トークンの交換と更新、ログアウト、API の呼び出し、S3 への署名付き POST、署名付き URL での表示は、テストの中の偽物でだけ確かめた
- **ブラウザーでの見た目と操作。** 偽物の API での表示は jsdom のテストで確かめたが、実際のブラウザーでは開いていない(レイアウト、`<dialog>`、新しいタブでのファイルの表示)
- **CloudFront 経由の API。** `X-Id-Token` と `x-amz-content-sha256` を付けた呼び出しが、CloudFront(OAC)と Lambda の関数 URL を通ることは、実機で確かめていない。Vite の中継(`API_PROXY_TARGET`)も、実際には動かしていない
- **トークンのエンドポイントの CORS。** ブラウザーから `{cognitoDomain}/oauth2/token` を呼べる前提である
- **グループへの追加の反映。** 「ログインし直す」は、手元のトークンを捨てて、認可からやり直す。これで新しいトークンにグループが入る前提である。更新(refresh)でも入るかは確かめていない
- **署名付き POST の項目。** `upload.fields` に `Content-Type` が入っている前提で、画面からは項目を足さない
- **アップロードに失敗したファイル。** `pending` のまま残り、5 個の上限に数えられる。消す API がないので、画面からは消せない

# apps/api

画面から呼ばれる HTTP の API。Hono を Lambda(nodejs24.x、arm64)で動かす。
CloudFront の後ろの、Lambda の関数 URL で呼ばれる(API Gateway は使わない)。ID トークンは、この Lambda が検証する。

## ビルドとテスト

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build   # dist/index.mjs と dist/lambda.zip を作る
```

Terraform の変数 `api_zip` に、`dist/lambda.zip` のパスを渡す。
先に [`../db`](../db/README.md) のスキーマとロールを流しておく。

`pnpm-workspace.yaml` は、esbuild のインストール時のスクリプトを実行しない、という設定だけを持つ(ワークスペースではない)。

## 構成

| ファイル | 内容 |
|---|---|
| `src/app.ts` | すべての経路。招待の確認、入力の確認、上限の判定 |
| `src/token.ts` | ID トークンの検証(`aws-jwt-verify`)と、クライアント ID の読み込み(Parameter Store) |
| `src/auth.ts` | グループのクレームの読み取りと、`getThreadAccess`(スレッドを見てよいかの判定。ここ1か所) |
| `src/limits.ts`、`src/time.ts` | 上限の判定と、日本時間の日・月の区切り |
| `src/cost.ts` | 月の費用の見積もりと、上限での停止 |
| `src/aws.ts` | S3 の署名付き URL、SQS、Cognito |
| `src/db.ts` | DSQL への接続と、競合(40001)のやり直し。`apps/worker` と同じ内容 |
| `src/thread-deletion.ts` | スレッドの削除。`apps/worker` と同じ内容 |
| `src/stale-runs.ts` | 止まったままの実行を失敗にする。`apps/worker` と同じ内容 |

`src/db.ts`、`src/thread-deletion.ts`、`src/stale-runs.ts`(と、そのテスト)は、`apps/worker` に同じものを置いている。直すときは両方を直す。

## 動きの要点

- **経路は `/api` の下。** 関数 URL には、`/api` を含む経路が届く(`GET /api/me` など)。`/api` の外と、知らない経路は、404 の JSON を返す。画面と同じオリジンなので、CORS の処理は持たない
- **ID トークンは `X-Id-Token` ヘッダーで受ける**(`Bearer` は付けない)。`Authorization` ヘッダーは見ない(CloudFront が、関数 URL への署名で上書きする)。イベントの `requestContext.authorizer` も見ない
- **すべての経路で、最初にトークンを検証する。** 署名(ユーザープールの JWKS)、発行元(`https://cognito-idp.<AWS_REGION>.amazonaws.com/<USER_POOL_ID>`)、対象(アプリクライアントの ID)、種類(`token_use` が `id`)、期限。ない、正しくない、期限切れは、どれも 401 `{"error":"unauthorized"}` で、理由は返さない。トークンは記録しない。JWKS は、実行環境が続く間、使い回す
- **アプリクライアントの ID は、Parameter Store から読む。** 環境変数 `USER_POOL_CLIENT_ID_PARAM` が、パラメーター(String)の名前を持つ(Terraform の依存の循環を避けるため、ID そのものは環境変数にできない)。最初の呼び出しで読み、読めたら実行環境が続く間は使い回す。読めなかった場合は覚えず、次の呼び出しでもう一度読む。読めない間と、`USER_POOL_ID` か `USER_POOL_CLIENT_ID_PARAM` がない間は、すべての呼び出しを 401 にして、エラーを記録する(Lambda の起動は止めない)
- すべての応答(成功、エラー、401、404)に `Cache-Control: no-store` を付ける。CloudFront にも、ブラウザーにも保存させない
- 本文のハッシュ(`x-amz-content-sha256`)は、画面が付け、CloudFront と関数 URL が確かめる。この Lambda は見ない

- 招待されていない利用者(許可されたグループに入っていない)は、DSQL に触る前に 403 `not_invited` で断る
- スレッドがない場合と、見る権限がない場合は、どちらも 404。メンバーが所有者だけの操作をした場合は 403 `forbidden`
- ID(スレッド、ファイル、実行)は、アプリが UUID を作る。競合でトランザクションをやり直しても、同じ ID になる
- **上限の判定と、並行する呼び出し。** DSQL が見つけるのは、同じ行への書き込みどうしの競合だけで、「数えてから足す」はそのままでは並行する呼び出しがどちらも通る。そこで、数える前に、同じトランザクションの中で共通の行に実際に書き込む。並行するトランザクションは、片方がコミットで失敗(40001)し、`db.tx` がやり直して数え直す
  - 指示: スレッドの行(`version` と `last_run_at`)、`app.locks` の `user:{sub}`、`month:{YYYY-MM}`(日本時間)
  - スレッドの作成: `app.locks` の `user:{sub}`
  - ファイルと共有の追加: スレッドの行(`version`)。並行する削除とも競合するので、消えたスレッドに行が残らない
  - `SELECT ... FOR UPDATE` には頼っていない。ロックの行は、`UPDATE` して、なければ `INSERT` する(`ON CONFLICT` は使っていない)。並行して作られて主キーが重なった場合(23505)も、競合としてやり直す
  - 月の行は全員で共通なので、指示の受け付けは、同時には1つずつしか通らない。この規模では問題にならない
- **月の費用の上限。** 今月(日本時間)の見積もりが `LIMIT_MONTHLY_COST_USD` を超えるなら、新しい指示を 429 `limit_monthly_cost` で断る。スレッドや結果を見ることは、そのままできる
  - 見積もりは、今月の `usage_runs` の行の合計。トークン数が記録された行は「入力 × `PRICE_INPUT_PER_MTOK_USD` + 出力 × `PRICE_OUTPUT_PER_MTOK_USD`(100 万トークンあたり)+ `COST_PER_RUN_OVERHEAD_USD`」、記録のない行(待ち、実行中、途中で止まった、時間切れ)は `COST_RESERVE_PER_RUN_USD`
  - 指示の受け付けでは、ほかの上限と同じトランザクションの中で、月のロックの行に書き込んだあとに、この指示の見込みの額を足して比べる。ちょうど上限なら受け付け、超えるなら断る
  - **1人が使える分。** 続けて、送る本人の行だけで同じ見積もりを出し、`LIMIT_MONTHLY_COST_USD × LIMIT_USER_COST_SHARE`(0〜1 の割合)を超えるなら、429 `limit_user_monthly_cost` で断る。1人で全体を止められないようにする。全体の上限を先に見る
  - `GET /me` の `usage.monthlyCostStopped` と `usage.userCostStopped` は、いま指示を送ると、その理由で断られるときに、ちょうど true になる(受け付けと同じ判定)。金額は返さない
  - 金額は、10^-12 ドル単位の整数(BigInt)で計算する。小数は使わない
  - 6 つの環境変数(`LIMIT_MONTHLY_COST_USD`、`LIMIT_USER_COST_SHARE`、`PRICE_INPUT_PER_MTOK_USD`、`PRICE_OUTPUT_PER_MTOK_USD`、`COST_PER_RUN_OVERHEAD_USD`、`COST_RESERVE_PER_RUN_USD`)のどれかが欠けているか、0 以上の 10 進の数(小数点以下 6 桁まで。割合は 1 以下)でなければ、停止として扱う(新しい指示を `limit_monthly_cost` で断り、2つの知らせは true)。Lambda の起動は止めない。コードは、これらの値の既定を持たない
  - キューに入れられずに `failed` にした実行と、待ちすぎで `failed` にされたままワーカーに届かなかった実行は、記録のない行のまま残り、その月は見込みの額で数えられる(API は `usage_runs` を書き換えられない)
- `GET /threads/:id` は、止まったままの実行(開始から 10 分を過ぎた `running`、作成から 6 時間を過ぎた `queued`)があれば、`failed` にしてから返す
- **アップロードは、2つの場所を使う。** 署名付きの POST は 5 分の間もう一度使えるので、エージェントが読む場所に直接は書かせない
  - 署名付きの POST が書けるのは `uploads/{thread_id}/{file_id}` だけ(大きさ、種類、キーの条件は同じ)
  - `/complete` が、`uploads/` のファイルを確かめ(HeadObject)、`threads/{thread_id}/{file_id}` へコピーし(CopyObject。確かめた ETag を条件にする)、コピー先の大きさと ETag を控えて `ready` にし、`uploads/` の方を消す
  - `files.s3_key`、表示用の URL、エージェントとツールが読むのは、`threads/` の方。ここに書ける署名付き URL は、発行しない
  - `ready` にする `UPDATE` は `status = 'pending'` を条件にする。並行する完了の呼び出しのうち、通るのは1つで、ほかは、いまの行を返す。`ready` になったあとの `/complete` は、コピーし直さない
- 署名付きの POST の `fields` には、`key`(`uploads/...`)と `Content-Type` が入っている。画面は `fields` をそのまま送り、最後に `file` を足す
- 作ってから 10 分を過ぎた `pending` のファイルは、期限切れとして扱う。上限に数えず、`GET /threads/:id` で返さず、次のアップロードの受け付けのときに、行と S3 のオブジェクト(`uploads/` と `threads/` の両方)を消す
- スレッドの削除は、先に行を消し、そのあとで S3(`threads/{id}/` と `uploads/{id}/`)と記憶を消す。行を消したあとの失敗は、記録して 204 を返す。残った S3 のファイルはワーカーの日次の掃除が消し、記憶は Memory の期限(30 日)で消える
- SQS に入れられなかった実行は `failed` にして、500 を返す。利用量は戻さない

## 確かめていないこと

実機(AWS)では動かしていない。型の確認、単体テスト、ビルド、ビルドした `index.mjs` を手元で読み込み、関数 URL の形のイベントに 401 と 404 が返ること、までを確かめた。トークンの検証は、手元で作った鍵と JWKS を使い、本物の `aws-jwt-verify` で試している(ネットワークは使わない)。

- DSQL への接続(`pg` と `@aws-sdk/dsql-signer` のトークン)と、SQL が DSQL で通ること
- S3 の CopyObject が、いまの権限(バケットのオブジェクトへの `s3:GetObject` と `s3:PutObject`)で通ること。タグのないオブジェクトのコピーには、ほかの権限は要らないはずだが、実機では確かめていない
- 並行して同じキーの行を作ったときに、DSQL が 40001 と 23505 のどちらを、どこで(文か、コミットか)返すか。どちらでも、やり直すようにしている
- 同じ行への `UPDATE` どうしが、コミットで 40001 になること(公式ページの表で確かめた。実機では確かめていない)。上限の判定は、これに頼っている
- 本物の Cognito の JWKS の取得(Lambda からの外向きの通信)と、本物の ID トークンでの検証
- Parameter Store の読み込み(`ssm:GetParameter`)
- CloudFront と関数 URL を通したときの、ヘッダーと本文の届き方(関数 URL のイベントの形は、Hono のアダプターのテストで確かめた)
- AgentCore Memory の `ListEvents` が、セッションがないときに何を返すか(`ResourceNotFoundException` は、空として扱っている)
- Cognito の `ListUsersInGroup` が返す属性(`sub`、`email`、`name`)。Google でログインした利用者に `name` がなければ、メールアドレスを名前にする

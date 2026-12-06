# apps/api

画面から呼ばれる HTTP API。Hono を Lambda(nodejs24.x、arm64)で動かす。
API Gateway が Cognito の ID トークンを検証したあとに呼ばれる。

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
| `src/auth.ts` | グループのクレームの読み取りと、`getThreadAccess`(スレッドを見てよいかの判定。ここ1か所) |
| `src/limits.ts`、`src/time.ts` | 上限の判定と、日本時間の日・月の区切り |
| `src/aws.ts` | S3 の署名付き URL、SQS、Cognito |
| `src/db.ts` | DSQL への接続と、競合(40001)のやり直し。`apps/worker` と同じ内容 |
| `src/thread-deletion.ts` | スレッドの削除。`apps/worker` と同じ内容 |

`src/db.ts` と `src/thread-deletion.ts`(と、そのテスト)は、`apps/worker` に同じものを置いている。直すときは両方を直す。

## 動きの要点

- 招待されていない利用者(許可されたグループに入っていない)は、DSQL に触る前に 403 `not_invited` で断る
- スレッドがない場合と、見る権限がない場合は、どちらも 404。メンバーが所有者だけの操作をした場合は 403 `forbidden`
- ID(スレッド、ファイル、実行)は、アプリが UUID を作る。競合でトランザクションをやり直しても、同じ ID になる
- 指示の受け付けは、スレッドの行を更新する。同じスレッドへの並行する指示や削除とは競合し、片方がやり直しになるので、スレッドごとの上限は正確に守られる。1日の上限と月の上限は、別のスレッドへの同時の指示で、わずかに超えることがある
- ファイルと共有の追加は、スレッドの行を `SELECT ... FOR UPDATE` で読む。並行する削除と競合させ、消えたスレッドに行が残らないようにする
- 署名付きの POST の `fields` には、`key` と `Content-Type` が入っている。画面は `fields` をそのまま送り、最後に `file` を足す
- 作ってから 10 分を過ぎた `pending` のファイルは、期限切れとして扱う。上限に数えず、`GET /threads/:id` で返さず、次のアップロードの受け付けのときに、行と S3 のオブジェクトを消す
- スレッドの削除は、S3、記憶、行の順に消す。スレッドの行は最後に消すので、途中で失敗しても、もう一度消せる
- SQS に入れられなかった実行は `failed` にして、500 を返す。利用量は戻さない

## 確かめていないこと

実機(AWS)では動かしていない。型の確認、単体テスト、ビルド、ビルドした `index.mjs` を手元で読み込んで 403 が返ること、までを確かめた。

- DSQL への接続(`pg` と `@aws-sdk/dsql-signer` のトークン)と、SQL が DSQL で通ること
- `SELECT ... FOR UPDATE` の DSQL での条件(公式ページで、競合の扱いだけを確かめた)
- HTTP API が `cognito:groups` を渡す形(配列、`[a b]`、JSON の文字列のどれでも読むようにしている)
- AgentCore Memory の `ListEvents` が、セッションがないときに何を返すか(`ResourceNotFoundException` は、空として扱っている)
- Cognito の `ListUsersInGroup` が返す属性(`sub`、`email`、`name`)。Google でログインした利用者に `name` がなければ、メールアドレスを名前にする

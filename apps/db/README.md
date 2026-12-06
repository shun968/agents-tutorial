# apps/db

Aurora DSQL のスキーマ(`schema.sql`)と、Lambda が使うデータベースのロール(`roles.sql`)。
Terraform では作らない。管理者が、ホストから `psql` で流す。

## 流し方

`dsql:DbConnectAdmin` を持つ IAM の利用者で、ホストから行う。トークンは 15 分で切れる。

```sh
cd infra
export PGHOST=$(terraform output -raw dsql_endpoint)
export PGUSER=admin PGDATABASE=postgres PGSSLMODE=require
export PGPASSWORD=$(aws dsql generate-db-connect-admin-auth-token \
  --hostname "$PGHOST" --region ap-northeast-1 --expires-in 900)

psql -v ON_ERROR_STOP=1 -f ../apps/db/schema.sql

psql -f ../apps/db/roles.sql \
  -v api_role_arn="$(terraform output -json lambda_role_arns | jq -r .api)" \
  -v worker_role_arn="$(terraform output -json lambda_role_arns | jq -r .worker)"
```

- DSQL は、1つのトランザクションに DDL を1文しか入れられない。`psql` の既定(自動コミット)のまま流す。`--single-transaction` は付けない
- `schema.sql` は何度流してもよい。ただし、`CREATE TABLE IF NOT EXISTS` は、すでにあるテーブルに列を足さない。`threads.version`、`files.etag`、`locks` を足す前の版を流してある場合は、データがないうちに `DROP TABLE app.threads;` と `DROP TABLE app.files;` を流してから、もう一度流す(`roles.sql` も流し直す)。`usage_runs` の `input_tokens` と `output_tokens` を足す前の版を流してある場合は、`ALTER TABLE app.usage_runs ADD COLUMN input_tokens bigint;` と `ALTER TABLE app.usage_runs ADD COLUMN output_tokens bigint;` を1文ずつ流す(DSQL でこの文が通ることは、確かめていない。データがなければ、`DROP TABLE app.usage_runs;` のあとに流し直してもよい)。`roles.sql` は、2回目には `CREATE ROLE` と `AWS IAM GRANT` が「すでにある」で失敗するが、残りの `GRANT` は通る(そのため `ON_ERROR_STOP` を付けていない)
- 索引は非同期で作られる。状態は `SELECT * FROM sys.jobs;` で見る
- ロールの対応付けは `SELECT * FROM sys.iam_pg_role_mappings;` で見る

## 中身

- スキーマ `app` に、`threads`、`thread_members`、`files`、`runs`、`usage_runs`、`locks` を置く
- `locks` と `threads.version` は、上限の判定のためのもの。DSQL が見つけるのは、同じ行への書き込みどうしの競合だけなので、API は数える前にこれらの行に書き込み、並行する呼び出しの片方をやり直させる
- `files.s3_key` は `threads/{thread_id}/{file_id}`。画面からのアップロードは `uploads/{thread_id}/{file_id}` に置かれ、完了のときに API がコピーする
- `files.etag` は、コピーした先の ETag。ワーカーが実行の前に、いまのファイルと合っているかを確かめる
- 行レベルセキュリティはない。「誰がどのスレッドを見てよいか」は、API の Lambda が判定する。データベースでは、ロールごとに触れるテーブルを絞るだけ
- `usage_runs.input_tokens` と `output_tokens` は、実行が終わったときにワーカーが書く。API が、月の費用の見積もりに使う。NULL の行は、1回あたりの見込みの額で数える
- `api` は `usage_runs` を消せず、書き換えられない。`worker` は、行を足せない(実行の状態とトークン数の更新と、掃除の削除だけ)
- 外部キーは使っていない。スレッドの削除は、アプリが子の行から順に消す

## 確かめたこと、確かめていないこと

- 公式ページで確かめた: 型(`uuid`、`text`、`bigint`、`timestamptz`)、`CREATE TABLE IF NOT EXISTS`、`CHECK`、`DEFAULT`、複合の主キー、`CREATE INDEX ASYNC IF NOT EXISTS`、`CREATE ROLE ... WITH LOGIN`、`AWS IAM GRANT`、`GRANT USAGE ON SCHEMA`
- 実機では流していない。次は公式ページで確かめていない: テーブル単位の `GRANT ... ON app.<table>`(公式の例は `ON ALL TABLES IN SCHEMA`)、`gen_random_uuid()` と `now()` を `DEFAULT` に書けること、`CREATE SCHEMA IF NOT EXISTS`、`aws dsql generate-db-connect-admin-auth-token` の引数の名前
- 公式ページには、いまは外部キーと連番も使えると書かれている。取り決めに合わせて、使っていない

-- Lambda が使うデータベースのロール。admin で接続して、schema.sql のあとに流す。
-- :api_role_arn と :worker_role_arn は、psql の -v で渡す(README を参照)。
-- 例: arn:aws:iam::<アカウント ID>:role/file-checker-api
-- ロール名(api、worker)は、Lambda の環境変数 DSQL_DB_ROLE と揃える。
-- CREATE ROLE と AWS IAM GRANT は、2回目に流すと「すでにある」というエラーになる。無視してよい。

CREATE ROLE api WITH LOGIN;

AWS IAM GRANT api TO :'api_role_arn';

CREATE ROLE worker WITH LOGIN;

AWS IAM GRANT worker TO :'worker_role_arn';

-- ---- api: 画面からの操作 ----

GRANT USAGE ON SCHEMA app TO api;

-- 作成、指示の受け付けでの last_run_at の更新、削除
GRANT SELECT, INSERT, UPDATE, DELETE ON app.threads TO api;

GRANT SELECT, INSERT, DELETE ON app.thread_members TO api;

-- UPDATE は、アップロードの完了(status、size_bytes)
GRANT SELECT, INSERT, UPDATE, DELETE ON app.files TO api;

-- UPDATE は、キューに入れられなかった実行と、止まったままの実行を failed にするときだけ
GRANT SELECT, INSERT, UPDATE, DELETE ON app.runs TO api;

-- 利用量は、数えることと足すことだけ。消せない
GRANT SELECT, INSERT ON app.usage_runs TO api;

-- 上限の判定の前に書き込む行
GRANT SELECT, INSERT, UPDATE ON app.locks TO api;

-- ---- worker: 実行と、日次の掃除 ----

GRANT USAGE ON SCHEMA app TO worker;

GRANT SELECT, DELETE ON app.threads TO worker;

GRANT SELECT, DELETE ON app.thread_members TO worker;

GRANT SELECT, DELETE ON app.files TO worker;

-- 実行の状態と結果を書く
GRANT SELECT, UPDATE, DELETE ON app.runs TO worker;

-- UPDATE は、実行が終わったときのトークン数の記録。DELETE は、62 日を過ぎた行の掃除
GRANT SELECT, UPDATE, DELETE ON app.usage_runs TO worker;

-- 古い月の行を消す
GRANT SELECT, DELETE ON app.locks TO worker;

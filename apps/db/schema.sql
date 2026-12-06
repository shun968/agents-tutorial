-- file-checker のスキーマ(Aurora DSQL)。admin で接続して流す。
-- DSQL は、1つのトランザクションに DDL を1文しか入れられない。
-- psql の既定(自動コミット)のまま、1文ずつ流すこと(--single-transaction は使わない)。
-- 外部キー、JSON 型、連番は使わない。ID はアプリが UUID を作って渡す。
-- 何度流してもよい(IF NOT EXISTS)。

CREATE SCHEMA IF NOT EXISTS app;

CREATE TABLE IF NOT EXISTS app.threads (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_sub   text        NOT NULL,
  owner_name  text        NOT NULL,
  title       text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_run_at timestamptz,
  -- スレッドごとの上限と削除を、並行する呼び出しと競合させるために、API が書き込みのたびに増やす
  version     bigint      NOT NULL DEFAULT 0
);

-- 所有者は、ここには入れない(threads.owner_sub で持つ)
CREATE TABLE IF NOT EXISTS app.thread_members (
  thread_id  uuid        NOT NULL,
  user_sub   text        NOT NULL,
  user_email text        NOT NULL,
  user_name  text        NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, user_sub)
);

-- s3_key は threads/{thread_id}/{id}(エージェントとツールが読む場所)。
-- 画面からのアップロードは uploads/{thread_id}/{id} に置かれ、完了のときに API がここへコピーする
CREATE TABLE IF NOT EXISTS app.files (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id    uuid        NOT NULL,
  name         text        NOT NULL,
  content_type text        NOT NULL CHECK (content_type IN ('application/pdf', 'image/png')),
  size_bytes   bigint      NOT NULL,
  s3_key       text        NOT NULL,
  status       text        NOT NULL CHECK (status IN ('pending', 'ready')),
  uploaded_by  text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- 完了のときにコピーした先(s3_key)の ETag。ワーカーが実行の前に、置き換えられていないかを確かめる
  etag         text
);

CREATE TABLE IF NOT EXISTS app.runs (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id   uuid        NOT NULL,
  sender_sub  text        NOT NULL,
  sender_name text        NOT NULL,
  instruction text        NOT NULL,
  status      text        NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  result      text,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz
);

-- 利用量の記録。追加だけを行い、スレッドを消しても残す(消して上限を戻せないようにする)。
-- 62 日を過ぎた行は、ワーカーの日次の掃除が消す
CREATE TABLE IF NOT EXISTS app.usage_runs (
  run_id     uuid        PRIMARY KEY,
  user_sub   text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- 実行が終わったときに、ワーカーが書く(エージェントが報告した場合)。月の費用の見積もりに使う。
  -- NULL の行は、1回あたりの見込みの額で数える
  input_tokens  bigint,
  output_tokens bigint
);

-- 上限の判定を、並行する呼び出しと競合させるための行。
-- DSQL が見つけるのは、同じ行への書き込みどうしの競合だけなので、数える前にここに書き込む。
-- キーは user:{sub}(利用者ごとの上限)と month:{YYYY-MM}(月の上限。日本時間)。
-- 古い month: の行は、ワーカーの日次の掃除が消す
CREATE TABLE IF NOT EXISTS app.locks (
  key     text   PRIMARY KEY,
  version bigint NOT NULL
);

-- 索引は非同期で作られる。文はすぐに job_id を返す。状態は sys.jobs で見る
CREATE INDEX ASYNC IF NOT EXISTS threads_owner_idx ON app.threads (owner_sub);

CREATE INDEX ASYNC IF NOT EXISTS thread_members_user_idx ON app.thread_members (user_sub);

CREATE INDEX ASYNC IF NOT EXISTS files_thread_idx ON app.files (thread_id);

CREATE INDEX ASYNC IF NOT EXISTS runs_thread_idx ON app.runs (thread_id, created_at);

CREATE INDEX ASYNC IF NOT EXISTS usage_runs_user_idx ON app.usage_runs (user_sub, created_at);

CREATE INDEX ASYNC IF NOT EXISTS usage_runs_created_idx ON app.usage_runs (created_at);

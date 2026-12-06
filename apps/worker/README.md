# apps/worker

SQS(順序つき)から起動して、AgentCore Runtime のエージェントを呼び、結果を DSQL に保存する Lambda(nodejs24.x、arm64)。
1日1回の呼び出し(`{"task":"cleanup"}`)では、保持期間を過ぎたスレッドを消す。

## ビルドとテスト

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build   # dist/index.mjs と dist/lambda.zip を作る
```

Terraform の変数 `worker_zip` に、`dist/lambda.zip` のパスを渡す。

## 構成

| ファイル | 内容 |
|---|---|
| `src/index.ts` | 入口。SQS のイベントと、掃除の呼び出しを見分ける |
| `src/run.ts` | 指示を1つ実行する |
| `src/agent.ts` | `InvokeAgentRuntime` の呼び出しと、応答の読み取り |
| `src/cleanup.ts` | 日次の掃除 |
| `src/db.ts`、`src/thread-deletion.ts`、`src/stale-runs.ts` | `apps/api` と同じ内容。直すときは両方を直す |

## 動きの要点

- スレッドか実行が消されていたら、何もしない。`queued` でない実行も、もう一度は実行しない
- エージェントの失敗、呼び出しの失敗、時間切れ(`RUN_TIMEOUT_SECONDS`)は、`failed` として記録して、普通に終わる。SQS にやり直させない(二重に課金されないように)。SDK のやり直しも止めている(`maxAttempts: 1`)
- エージェントを呼ぶ前の失敗(DSQL や S3 に届かない、など)だけを投げる。SQS が1回やり直す。実行を `running` にするのは、エージェントを呼ぶ直前の最後の文なので、その前の失敗では実行は `queued` のまま残る
- 実行の前に、渡すファイルを S3 で確かめる(HeadObject)。大きさか ETag が、アップロードの完了のときに控えたものと違う場合、ファイルがない場合は、エージェントを呼ばずに `failed` にする。ファイルは、完了のときに API が `threads/` へコピーしたもので、署名付き URL では書き換えられない。ここは、食い違いに気づくための確認
- Runtime のセッションは、実行ごとに分ける(`runtimeSessionId` は実行の ID)。呼び出しが終わったあとと、時間切れのあとに、`StopRuntimeSession` でセッションを止める。止められなくても、記録して先に進む
- エージェントの応答に `usage`(`input_tokens`、`output_tokens`)があれば、成功でも失敗でも、`usage_runs` の行に書く。API が、月の費用の見積もりに使う。0 以上の整数でなければ無視する。`LIMIT_TOTAL_TOKENS_PER_RUN` の 2 倍(環境変数がなければ 600,000 の 2 倍)を超える値は、その値にする。書き込みに失敗しても、実行は失敗にしない(記録して先に進む。その行は、見込みの額で数えられる)
- エージェントを一度も呼ばずに終わった実行は、利用量を 0 として記録する(記録のない行は、見込みの額で数えられ続けるため)。すでに記録のある行は、書き換えない。対象は、スレッドか実行が消されていた、一度も `running` にならずに閉じられていた(`started_at` がない)、ファイルの確認で失敗にした、`running` にする直前にほかで閉じられた、の場合
- 一度でも `running` になった実行は、0 にしない。`running` にするのはエージェントを呼ぶ直前なので、呼んでいる可能性が高く、使われたトークン数が分からない。`running` のまま渡し直された実行と、時間切れなどで報告のなかった実行は、見込みの額のままにする
- `running` のまま渡し直された実行(前のワーカーが途中で止まった)は、エージェントを呼ばずに `failed` にする
- 実行中にスレッドが消されていたら、結果は保存されない。エージェントが書いた記憶を消す
- 結果は 200,000 文字、エラーは 2,000 文字で切る(DSQL の `text` は 1 MiB まで)
- 掃除(1日1回)は、次の順に行う。Lambda の残り時間が 30 秒を切ったら、続きを翌日に回す
  1. 止まったままの実行(開始から 10 分を過ぎた `running`、作成から 6 時間を過ぎた `queued`)を `failed` にする
  2. 保持期間を過ぎたスレッドを、ID の順に1つずつ消す。先に行を消し(保持期間を過ぎていることを、消す文の条件で確かめる)、そのあとで S3(`threads/{id}/` と `uploads/{id}/`)と記憶を消す。選んだあとに新しい指示が来たスレッドは、何も消さない。1つ失敗しても続け、同じ回では選び直さない
  3. ファイルのバケットの `threads/{id}/` のうち、スレッドの行がないものを消す(行を消したあとで、S3 の削除に失敗した場合に残る)。`uploads/` の下は、バケットのライフサイクル(1 日)に任せる
  4. `usage_runs` の 62 日を過ぎた行を、1,000 行ずつ消す
  5. `app.locks` の古い月の行を消す

## 確かめていないこと

実機(AWS)では動かしていない。型の確認、単体テスト、ビルド、ビルドした `index.mjs` を手元で読み込むこと、までを確かめた。

- `InvokeAgentRuntimeCommand` の引数の名前(`agentRuntimeArn`、`runtimeSessionId`、`payload`、`contentType`、`accept`)と、応答の読み方(`response.transformToString()`)は、SDK の型定義で確かめた。実際の応答の形(JSON がそのまま返るか)は確かめていない。`{"result"}` か `{"error"}` の JSON、それを文字列にしたもの、`data:` で始まる逐次の形式を読めるようにしている
- `StopRuntimeSessionCommand` の引数の名前(`agentRuntimeArn`、`runtimeSessionId`)は、SDK の型定義で確かめた。止めたあとに課金が止まること、終わったセッションを止めたときの応答は確かめていない
- 行を消したあとで記憶の削除に失敗した場合、記憶は Memory の期限(30 日)まで残る。持ち主のいない記憶を探して消すことは、していない
- AgentCore Memory の `ListEvents` と `DeleteEvent` の動き(引数の名前は、SDK の型定義で確かめた)

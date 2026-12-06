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
| `src/db.ts`、`src/thread-deletion.ts` | `apps/api` と同じ内容。直すときは両方を直す |

## 動きの要点

- スレッドか実行が消されていたら、何もしない。`queued` でない実行も、もう一度は実行しない
- エージェントの失敗、呼び出しの失敗、時間切れ(`RUN_TIMEOUT_SECONDS`)は、`failed` として記録して、普通に終わる。SQS にやり直させない(二重に課金されないように)。SDK のやり直しも止めている(`maxAttempts: 1`)
- エージェントを呼ぶ前の失敗(DSQL に届かない、など)だけを投げる。SQS が1回やり直す
- `running` のまま渡し直された実行(前のワーカーが途中で止まった)は、エージェントを呼ばずに `failed` にする
- 実行中にスレッドが消されていたら、結果は保存されない。エージェントが書いた記憶を消す
- 結果は 200,000 文字、エラーは 2,000 文字で切る(DSQL の `text` は 1 MiB まで)
- 掃除は、スレッドを1つずつ消す(S3、記憶、行の順)。1つ失敗しても続け、翌日にもう一度試す。`usage_runs` は、62 日を過ぎた行を 1,000 行ずつ消す。Lambda の残り時間が 30 秒を切ったら、続きを翌日に回す

## 確かめていないこと

実機(AWS)では動かしていない。型の確認、単体テスト、ビルド、ビルドした `index.mjs` を手元で読み込むこと、までを確かめた。

- `InvokeAgentRuntimeCommand` の引数の名前(`agentRuntimeArn`、`runtimeSessionId`、`payload`、`contentType`、`accept`)と、応答の読み方(`response.transformToString()`)は、SDK の型定義で確かめた。実際の応答の形(JSON がそのまま返るか)は確かめていない。`{"result"}` か `{"error"}` の JSON、それを文字列にしたもの、`data:` で始まる逐次の形式を読めるようにしている
- 時間切れで呼び出しを中断したとき、Runtime の側の処理が止まるかどうか。止まらない場合、エージェントは動き続け、次の指示と重なることがある
- AgentCore Memory の `ListEvents` と `DeleteEvent` の動き(引数の名前は、SDK の型定義で確かめた)

# apps/agent

ファイルを検証するエージェント。AgentCore Runtime に、S3 の ZIP(direct code deployment)で置く。
Strands Agents と `bedrock-agentcore` SDK を使い、モデルは Bedrock の `MODEL_ID` を呼ぶ。

## 構成

| ファイル | 内容 |
|---|---|
| `main.py` | 入口。8080 番で `POST /invocations` と `GET /ping` に応える |
| `checker/service.py` | 1回の実行の流れ。`{"result"}` か `{"error"}` を返す |
| `checker/payload.py` | ワーカーからの入力の検証。`s3_key` が `threads/{thread_id}/{file_id}` と一致するかを見る |
| `checker/tools.py` | モデルに見せるツール。`file_id` が今回の添付にあるかを確かめ、`thread_id` を付けて Gateway を呼ぶ |
| `checker/gateway.py` | Gateway(MCP)の `tools/call` を、SigV4(サービス名 `bedrock-agentcore`)で署名して送る |
| `checker/interpreter.py` | `run_python`。Code Interpreter のセッションを 1 つ使い、回数を数え、最後に止める |
| `checker/memory.py` | Memory のイベントの読み書き(`actorId` は `thread`、`sessionId` はスレッドの ID) |
| `checker/prompt.py` | システムプロンプトと、モデルへの入力の組み立て |

## 使い方

```bash
uv sync            # 開発用の環境
uv run pytest      # テスト(AWS は呼ばない)
./build.sh         # dist/agent.zip を作る(Linux arm64 / CPython 3.13 の依存を ZIP のルートに入れる)
```

環境変数: `MODEL_ID`、`MEMORY_ID`、`GATEWAY_URL`、`CODE_INTERPRETER_ID`、`FILES_BUCKET`、`LIMIT_CODE_RUNS`、`AWS_REGION`。
任意: `GATEWAY_TARGET_NAME`(既定 `file-tools`)、`MCP_PROTOCOL_VERSION`(既定 `2025-11-25`)。

## 添付ファイルの渡し方

- PNG は、3.5 MB 以下で縦横 8000 px 以下なら、画像としてモデルにも渡す(Converse の上限は 3.75 MB)。
- PDF は、モデルに直接は渡さない。Claude Haiku 5.5 が Converse の `document` を受け付けるかを、公式ページで確認できなかったため。ツールで読む。
- Code Interpreter には、最初の `run_python` のときに `writeFiles` で `<file_id>.pdf` / `<file_id>.png` として置く。

## 確かめていないこと

AWS には接続していない。次は、公式ページか SDK の定義を読んだだけで、実機では確かめていない。

- arm64 の依存を入れた ZIP が、Runtime で起動すること(手元は x86_64 のため、ZIP の中身は実行していない)
- Gateway が、`initialize` なしの `tools/call` と、`MCP-Protocol-Version: 2025-11-25` を受け付けること
- Gateway が Lambda の戻り値を、`result.content[].text` に JSON の文字列として入れて返すこと
- Code Interpreter の `writeFiles` に、10 MB のファイルを 1 回で渡せること
- Memory の `ListEvents` が返す順番(時刻で並べ直している)
- モデルの呼び出し(Haiku 5.5 の思考つきの応答と、ツールの併用)

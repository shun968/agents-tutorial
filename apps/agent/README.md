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
| `checker/gateway.py` | Gateway(MCP)の `tools/call` を、SigV4(サービス名 `bedrock-agentcore`)で署名して送る。長い結果は、JSON の形を保って切り、`truncated` を立てる |
| `checker/interpreter.py` | `run_python`。Code Interpreter のセッションを 1 つ使い、回数を数え、最後に止める。置けなかった添付は次の呼び出しでやり直し、それでも無いものは結果の `missing_files` に出す |
| `checker/limits.py` | 1回の実行の上限。締め切り、ツールを呼べる回数、締め切りを過ぎたらモデルを呼ぶ前に止めるフック |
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

## 応答

```json
{ "result": "…", "usage": { "input_tokens": 1200, "output_tokens": 300 } }
{ "error": "…",  "usage": { "input_tokens": 1200, "output_tokens": 300 } }
```

`usage` は、1回の実行でモデルが使ったトークンの合計(画像なしでのやり直しをした場合は、両方の試みの合計)。
成功でも失敗(上限での停止、タイムアウト、途中の例外)でも、入力か出力のどちらかの数が 1 以上取れていれば付ける。
数が 1 つも取れていない場合は、0 を返さず、`usage` のキーごと省く(入力の検証や記憶の読み込みでの失敗、最初のモデルの呼び出しが断られた場合、途中で失敗した場合)。
省かれた実行は、費用の見積もりで「不明」として扱える。Strands の集計(`inputTokens`、`outputTokens`、`totalTokens`)から読む。
キャッシュの読み書きが `inputTokens` に入っていない場合に備え、入力は `totalTokens - outputTokens` と比べて大きい方にする。
モデルの呼び出しが途中で失敗した場合、その 1 回分は集計に入らない(Bedrock が数を返さないため)。

## 1回の実行の上限

| 環境変数 | 既定 | 内容 |
|---|---|---|
| `RUN_DEADLINE_SECONDS` | 270 | 実行の最初から測る締め切り。過ぎると、ツールは断り、次のモデルの呼び出しの前に止め、記憶には残さず、`{"error"}`(タイムアウト)を返す |
| `LIMIT_TOOL_CALLS` | 15 | ツールの呼び出しの合計(3 種類を合わせて数える)。超えた呼び出しは断る |
| `LIMIT_CODE_RUNS` | 5 | `run_python` だけの回数 |
| `LIMIT_MODEL_TURNS` | 20 | モデルの呼び出しの回数(Strands の `limits={"turns": N}`)。達すると `{"error"}` を返す |
| `LIMIT_TOTAL_TOKENS` | 600000 | 入力と出力のトークンの合計(Strands の `limits={"total_tokens": M}`)。ターンの前に確かめるので、最後の 1 回分は超えうる。達すると `{"error"}` を返す |

回数とトークンの上限は、画像なしでのやり直しを含めた実行全体にかかる(前の試みで使った分を引く)。
同じファイルと同じページの範囲の `extract_pdf_text` は、1回の実行で 1 度だけ返す。
Code Interpreter のセッションの寿命は、締め切りの残り + 30 秒にする。

実行の間で、プロセスの中に状態は持たない。過去のやりとりは Memory だけから読む。

## 添付ファイルの渡し方

- PNG は、3.5 MB 以下で縦横 8000 px 以下なら、画像としてモデルにも渡す(Converse の上限は 3.75 MB)。合計は 12 MB まで。
- 渡す前に、PNG として復号できるかを確かめる(チャンクの長さと CRC、IEND、IDAT の zlib の展開)。壊れた PNG は渡さず、一覧の `image_note` でモデルに伝える。正しいが大きすぎる PNG(縦横 8000 px 超など)は、「壊れている」ではなく「大きすぎる」と伝える。
- 画像を付けた要求が Bedrock の ValidationException で断られたら、画像を付けずに 1 回だけやり直す。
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
- 画像が原因の失敗が、ValidationException として返ること(やり直しの条件にしている)
- モデルの呼び出しの最中に締め切りを過ぎた場合、その呼び出しは途中では止めない(終わった時点で止まる)

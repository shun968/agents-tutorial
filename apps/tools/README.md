# apps/tools

自作ツールの Lambda。AgentCore Gateway(MCP)のターゲットとして呼ばれる。

| ツール | 内容 |
|---|---|
| `get_file_info` | PDF はページ数・メタデータ・暗号化の有無・大きさ。PNG は幅・高さ・ビット深度・色の形式・大きさ |
| `extract_pdf_text` | PDF のテキストをページごとに返す。`LIMIT_PDF_MAX_PAGES` を超える PDF は断る。全体で 60,000 文字まで |

引数は `{ "thread_id", "file_id", "first_page"?, "last_page"? }`。2 つの ID を UUID(小文字の正規形)として検証し、
`FILES_BUCKET` の `threads/{thread_id}/{file_id}` だけを読む。種類は、名前ではなく先頭のバイトで判定する。
エラーは `{"error": "..."}` で返す。

ツールの名前は、`context.client_context.custom["bedrockAgentCoreToolName"]` に `ターゲット名___ツール名` の形で届く。

## 使い方

```bash
uv sync            # 開発用の環境
uv run pytest      # テスト(S3 は botocore の Stubber で差し替える)
./build.sh         # dist/lambda.zip を作る(handler.py と pypdf。boto3 はランタイムのものを使う)
```

環境変数: `FILES_BUCKET`、`LIMIT_PDF_MAX_PAGES`。任意: `LIMIT_FILE_MAX_BYTES`(既定 10485760)。

## 確かめていないこと

- Gateway から呼ばれたときの event と context の形(公式ページの説明のとおりに実装した。実機では確かめていない)
- AES で暗号化された PDF は、`cryptography` を入れていないため、パスワードが空でも読めない(`encrypted: true` とだけ返す)
- 画像だけの PDF(スキャン)からは、テキストは取れない

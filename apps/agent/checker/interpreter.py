"""AgentCore Code Interpreter。1回の実行で 1 つのセッションを使い、最後に止める。"""

import json
import logging
import threading

logger = logging.getLogger(__name__)

SESSION_TIMEOUT_SECONDS = 600
MAX_OUTPUT_CHARS = 20_000
# 添付の上限(10 MB)より大きいものは読まない
MAX_FILE_BYTES = 10 * 1024 * 1024


def _clip(text: str) -> str:
    return text if len(text) <= MAX_OUTPUT_CHARS else text[:MAX_OUTPUT_CHARS] + "\n…(以下省略)"


class CodeRunner:
    """run_python の中身。呼び出しの回数を数え、上限を超えたら実行しない。"""

    def __init__(self, client, s3, interpreter_id: str, bucket: str, request, limit: int):
        self._client = client
        self._s3 = s3
        self._interpreter_id = interpreter_id
        self._bucket = bucket
        self._request = request
        self._limit = limit
        self._calls = 0
        self._session_id: str | None = None
        # ツールは並行して呼ばれることがある
        self._lock = threading.Lock()

    @property
    def calls(self) -> int:
        return self._calls

    def run(self, code: str) -> str:
        with self._lock:
            if self._calls >= self._limit:
                return json.dumps(
                    {"error": f"コードの実行は 1 回の実行につき {self._limit} 回まで。これ以上は実行できない"},
                    ensure_ascii=False,
                )
            # 失敗した呼び出しも 1 回と数える
            self._calls += 1
            try:
                if self._session_id is None:
                    self._start()
                return self._execute(code)
            except Exception as e:  # noqa: BLE001 (モデルにはエラーとして返し、実行は続ける)
                logger.exception("code interpreter failed")
                return json.dumps({"error": f"コードを実行できなかった ({type(e).__name__})"}, ensure_ascii=False)

    def close(self) -> None:
        with self._lock:
            if self._session_id is None:
                return
            session_id, self._session_id = self._session_id, None
            try:
                self._client.stop_code_interpreter_session(
                    codeInterpreterIdentifier=self._interpreter_id, sessionId=session_id
                )
            except Exception:  # noqa: BLE001 (止められなくても、セッションは時間切れで終わる)
                logger.exception("failed to stop code interpreter session")

    def _start(self) -> None:
        response = self._client.start_code_interpreter_session(
            codeInterpreterIdentifier=self._interpreter_id,
            name=f"run-{self._request.run_id}",
            sessionTimeoutSeconds=SESSION_TIMEOUT_SECONDS,
        )
        self._session_id = response["sessionId"]
        # 添付ファイルを、セッションの作業ディレクトリに置く
        for f in self._request.files:
            body = self._s3.get_object(Bucket=self._bucket, Key=f.s3_key)["Body"].read(MAX_FILE_BYTES + 1)
            if len(body) > MAX_FILE_BYTES:
                logger.warning("skip large file %s", f.file_id)
                continue
            self._invoke("writeFiles", {"content": [{"path": f.sandbox_path, "blob": body}]})

    def _invoke(self, name: str, arguments: dict) -> dict:
        response = self._client.invoke_code_interpreter(
            codeInterpreterIdentifier=self._interpreter_id,
            sessionId=self._session_id,
            name=name,
            arguments=arguments,
        )
        result: dict = {}
        # 応答はイベントのストリーム。最後まで読まないと、エラーに気づけない
        for event in response["stream"]:
            if "result" in event:
                result = event["result"]
            else:
                for key, value in event.items():
                    if key.endswith("Exception"):
                        raise RuntimeError(f"{key}: {value.get('message', '')}")
        return result

    def _execute(self, code: str) -> str:
        result = self._invoke("executeCode", {"code": code, "language": "python", "clearContext": False})
        structured = result.get("structuredContent") or {}
        texts = [c.get("text", "") for c in result.get("content", []) if c.get("type") == "text"]
        output = {
            "stdout": _clip(structured.get("stdout") or ""),
            "stderr": _clip(structured.get("stderr") or ""),
            "exit_code": structured.get("exitCode"),
            "is_error": bool(result.get("isError")),
            "remaining_runs": self._limit - self._calls,
        }
        if not output["stdout"] and not output["stderr"] and texts:
            output["stdout"] = _clip("\n".join(texts))
        return json.dumps(output, ensure_ascii=False)

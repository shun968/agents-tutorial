"""AgentCore Code Interpreter。1回の実行で 1 つのセッションを使い、最後に止める。"""

import json
import logging
import math
import threading

from .limits import DEADLINE_MESSAGE, Deadline, ToolBudget

logger = logging.getLogger(__name__)

# 締め切りがないときのセッションの寿命
SESSION_TIMEOUT_SECONDS = 600
# 締め切りの残りに足す余裕。API が受け付ける範囲は 1〜28800 秒
SESSION_TIMEOUT_MARGIN_SECONDS = 30
SESSION_TIMEOUT_MAX_SECONDS = 28_800
MAX_OUTPUT_CHARS = 20_000
# 添付の上限(10 MB)より大きいものは読まない
MAX_FILE_BYTES = 10 * 1024 * 1024


def _clip(text: str) -> str:
    return text if len(text) <= MAX_OUTPUT_CHARS else text[:MAX_OUTPUT_CHARS] + "\n…(以下省略)"


def _error(message: str) -> str:
    return json.dumps({"error": message}, ensure_ascii=False)


class CodeRunner:
    """run_python の中身。呼び出しの回数を数え、上限を超えたら実行しない。"""

    def __init__(
        self,
        client,
        s3,
        interpreter_id: str,
        bucket: str,
        request,
        limit: int,
        deadline: Deadline | None = None,
        budget: ToolBudget | None = None,
    ):
        self._client = client
        self._s3 = s3
        self._interpreter_id = interpreter_id
        self._bucket = bucket
        self._request = request
        self._limit = limit
        self._deadline = deadline
        self._budget = budget
        self._calls = 0
        self._session_id: str | None = None
        # 置き終えたファイルの ID。セッションの開始とは別に持ち、失敗した分は次の呼び出しでやり直す
        self._uploaded: set[str] = set()
        # ツールは並行して呼ばれることがある
        self._lock = threading.Lock()

    @property
    def calls(self) -> int:
        return self._calls

    def run(self, code: str) -> str:
        with self._lock:
            if self._deadline is not None and self._deadline.expired():
                return _error(DEADLINE_MESSAGE)
            if self._calls >= self._limit:
                return _error(f"コードの実行は 1 回の実行につき {self._limit} 回まで。これ以上は実行できない")
            # ツール全体の回数にも数える
            if self._budget is not None and not self._budget.take():
                return _error(self._budget.message())
            # 失敗した呼び出しも 1 回と数える
            self._calls += 1
            try:
                if self._session_id is None:
                    self._start()
                missing = self._upload_missing()
                return self._execute(code, missing)
            except Exception as e:  # noqa: BLE001 (モデルにはエラーとして返し、実行は続ける)
                logger.exception("code interpreter failed")
                return _error(f"コードを実行できなかった ({type(e).__name__})")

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
            sessionTimeoutSeconds=self._session_timeout(),
        )
        self._session_id = response["sessionId"]

    def _session_timeout(self) -> int:
        """実行が外から止められても、セッションが長く残らないようにする。"""
        if self._deadline is None:
            return SESSION_TIMEOUT_SECONDS
        seconds = math.ceil(self._deadline.remaining()) + SESSION_TIMEOUT_MARGIN_SECONDS
        return max(1, min(seconds, SESSION_TIMEOUT_MAX_SECONDS))

    def _upload_missing(self) -> list[str]:
        """まだ置けていない添付ファイルを、作業ディレクトリに置く。置けなかったものの sandbox_path を返す。"""
        missing: list[str] = []
        for f in self._request.files:
            if f.file_id in self._uploaded:
                continue
            try:
                body = self._s3.get_object(Bucket=self._bucket, Key=f.s3_key)["Body"].read(MAX_FILE_BYTES + 1)
                if len(body) > MAX_FILE_BYTES:
                    raise ValueError("file too large")
                self._invoke("writeFiles", {"content": [{"path": f.sandbox_path, "blob": body}]})
                self._uploaded.add(f.file_id)
            except Exception:  # noqa: BLE001 (1 つ置けなくても、ほかのファイルとコードの実行は続ける)
                logger.exception("failed to upload %s", f.file_id)
                missing.append(f.sandbox_path)
        return missing

    def _invoke(self, name: str, arguments: dict) -> dict:
        response = self._client.invoke_code_interpreter(
            codeInterpreterIdentifier=self._interpreter_id,
            sessionId=self._session_id,
            name=name,
            arguments=arguments,
        )
        result: dict | None = None
        # 応答はイベントのストリーム。途中のエラーは、botocore が読み取りの際に例外(EventStreamError)にする
        for event in response["stream"]:
            if "result" in event:
                result = event["result"]
        if result is None:
            raise RuntimeError(f"{name}: 結果が返らなかった")
        if name != "executeCode" and result.get("isError"):
            raise RuntimeError(f"{name}: 失敗した")
        return result

    def _execute(self, code: str, missing: list[str]) -> str:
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
        if missing:
            output["missing_files"] = missing
            output["note"] = "missing_files のファイルは、作業ディレクトリに置けなかった。コードからは読めない"
        return json.dumps(output, ensure_ascii=False)

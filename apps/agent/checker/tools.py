"""モデルに見せるツール。

モデルが渡せるのは file_id(とページの範囲、コード)だけ。スレッドの ID と S3 のキーは、
ワーカーから受け取った値をここで付ける。モデルには選ばせない。
"""

import json
import threading

from strands import tool

from .limits import DEADLINE_MESSAGE, Deadline, ToolBudget
from .gateway import GatewayClient
from .interpreter import CodeRunner
from .payload import RunRequest


def _error(message: str) -> str:
    return json.dumps({"error": message}, ensure_ascii=False)


def _is_page(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


class FileToolbox:
    """ツールの中身。file_id がこの実行の添付に含まれるかを確かめてから、Gateway を呼ぶ。"""

    def __init__(
        self,
        request: RunRequest,
        gateway: GatewayClient,
        target: str,
        deadline: Deadline | None = None,
        budget: ToolBudget | None = None,
    ):
        self._request = request
        self._gateway = gateway
        self._target = target
        self._deadline = deadline
        self._budget = budget
        # すでに返したテキスト抽出(ファイルとページの範囲)。同じものを、文脈に何度も入れない
        self._extracted: set[tuple] = set()
        self._lock = threading.Lock()

    def _refusal(self) -> str | None:
        """締め切りか回数の上限で断る場合の文面。呼べるなら None(1 回分を使う)。"""
        if self._deadline is not None and self._deadline.expired():
            return _error(DEADLINE_MESSAGE)
        if self._budget is not None and not self._budget.take():
            return _error(self._budget.message())
        return None

    def _call(self, tool_name: str, file_id: str, extra: dict | None = None) -> str:
        arguments = {"thread_id": self._request.thread_id, "file_id": file_id, **(extra or {})}
        return self._gateway.call_tool(f"{self._target}___{tool_name}", arguments)

    def get_file_info(self, file_id: object) -> str:
        refusal = self._refusal()
        if refusal:
            return refusal
        f = self._request.find_file(file_id)
        if f is None:
            return _error("この file_id は、今回の添付ファイルにない")
        return self._call("get_file_info", f.file_id)

    def extract_pdf_text(self, file_id: object, first_page: object = None, last_page: object = None) -> str:
        refusal = self._refusal()
        if refusal:
            return refusal
        f = self._request.find_file(file_id)
        if f is None:
            return _error("この file_id は、今回の添付ファイルにない")
        if f.kind != "pdf":
            return _error("このファイルは PDF ではない")
        extra: dict = {}
        for key, value in (("first_page", first_page), ("last_page", last_page)):
            if value is None:
                continue
            if not _is_page(value):
                return _error(f"{key} は 1 以上の整数にする")
            extra[key] = value
        if "first_page" in extra and "last_page" in extra and extra["first_page"] > extra["last_page"]:
            return _error("first_page は last_page 以下にする")
        key = (f.file_id, extra.get("first_page"), extra.get("last_page"))
        with self._lock:
            if key in self._extracted:
                return _error("同じファイルとページの範囲のテキストは、すでに上で返した。それを使うこと")
            self._extracted.add(key)
        try:
            return self._call("extract_pdf_text", f.file_id, extra)
        except Exception:
            # 失敗した呼び出しは、やり直せるようにする
            with self._lock:
                self._extracted.discard(key)
            raise


def build_tools(toolbox: FileToolbox, runner: CodeRunner) -> list:
    """Strands のツールにする。説明文は、モデルが読む。"""

    @tool
    def get_file_info(file_id: str) -> str:
        """添付ファイルの基本情報を返す。PDF はページ数・メタデータ・暗号化の有無、PNG は幅・高さ・色の形式。

        Args:
            file_id: 添付ファイルの一覧にある ID
        """
        return toolbox.get_file_info(file_id)

    @tool
    def extract_pdf_text(file_id: str, first_page: int | None = None, last_page: int | None = None) -> str:
        """PDF の添付ファイルから、ページごとのテキストを取り出す。

        Args:
            file_id: 添付ファイルの一覧にある ID
            first_page: 最初のページ(1 から数える)。省略すると先頭から
            last_page: 最後のページ。省略すると末尾まで
        """
        return toolbox.extract_pdf_text(file_id, first_page, last_page)

    @tool
    def run_python(code: str) -> str:
        """隔離された環境で Python のコードを実行し、標準出力などを返す。外部とは通信できない。

        添付ファイルは、作業ディレクトリに「一覧の sandbox_path」の名前で置かれている。
        実行できる回数には上限がある。結果は print で出力すること。

        Args:
            code: 実行する Python のコード
        """
        return runner.run(code)

    return [get_file_info, extract_pdf_text, run_python]

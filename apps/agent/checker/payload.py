"""ワーカーから受け取る入力の検証。"""

import re
from dataclasses import dataclass

# 小文字の正規形だけを通す。S3 のキーに使うため、表記のゆれを認めない
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

CONTENT_TYPES = {"application/pdf": "pdf", "image/png": "png"}
MAX_INSTRUCTION_CHARS = 4000
MAX_FILES = 20
MAX_NAME_CHARS = 255


class PayloadError(ValueError):
    """入力が取り決めに合わない。"""


@dataclass(frozen=True)
class FileRef:
    file_id: str
    name: str
    content_type: str
    size_bytes: int
    s3_key: str

    @property
    def kind(self) -> str:
        return CONTENT_TYPES[self.content_type]

    @property
    def sandbox_path(self) -> str:
        """Code Interpreter の中での置き場所。利用者が付けた名前は使わない。"""
        return f"{self.file_id}.{self.kind}"


@dataclass(frozen=True)
class RunRequest:
    thread_id: str
    run_id: str
    instruction: str
    files: tuple[FileRef, ...]

    def find_file(self, file_id: object) -> FileRef | None:
        for f in self.files:
            if f.file_id == file_id:
                return f
        return None


def is_uuid(value: object) -> bool:
    return isinstance(value, str) and UUID_RE.fullmatch(value) is not None


def parse_payload(payload: object) -> RunRequest:
    if not isinstance(payload, dict):
        raise PayloadError("payload は JSON のオブジェクトにする")

    thread_id = payload.get("thread_id")
    run_id = payload.get("run_id")
    instruction = payload.get("instruction")
    raw_files = payload.get("files", [])

    if not is_uuid(thread_id):
        raise PayloadError("thread_id が UUID ではない")
    if not is_uuid(run_id):
        raise PayloadError("run_id が UUID ではない")
    if not isinstance(instruction, str) or not instruction.strip():
        raise PayloadError("instruction が空")
    if len(instruction) > MAX_INSTRUCTION_CHARS:
        raise PayloadError("instruction が長すぎる")
    if not isinstance(raw_files, list) or len(raw_files) > MAX_FILES:
        raise PayloadError("files が配列ではないか、多すぎる")

    files: list[FileRef] = []
    seen: set[str] = set()
    for raw in raw_files:
        if not isinstance(raw, dict):
            raise PayloadError("files の要素がオブジェクトではない")
        file_id = raw.get("file_id")
        name = raw.get("name")
        content_type = raw.get("content_type")
        size_bytes = raw.get("size_bytes")
        s3_key = raw.get("s3_key")

        if not is_uuid(file_id):
            raise PayloadError("file_id が UUID ではない")
        if file_id in seen:
            raise PayloadError("file_id が重複している")
        if not isinstance(name, str) or not name or len(name) > MAX_NAME_CHARS:
            raise PayloadError("name が不正")
        if content_type not in CONTENT_TYPES:
            raise PayloadError("content_type は application/pdf か image/png")
        if isinstance(size_bytes, bool) or not isinstance(size_bytes, int) or size_bytes < 0:
            raise PayloadError("size_bytes が不正")
        # キーは受け取った値を信じず、スレッドとファイルの ID から決まる形と一致するかを見る
        if s3_key != f"threads/{thread_id}/{file_id}":
            raise PayloadError("s3_key がこのスレッドのものではない")

        seen.add(file_id)
        files.append(FileRef(file_id, name, content_type, size_bytes, s3_key))

    return RunRequest(thread_id, run_id, instruction, tuple(files))

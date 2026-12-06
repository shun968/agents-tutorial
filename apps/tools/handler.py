"""file-checker の自作ツール。AgentCore Gateway(MCP)のターゲットになる Lambda。

Gateway は、ツールの引数を event に、ツールの名前を context.client_context.custom に入れて呼ぶ。
読むのは FILES_BUCKET の threads/{thread_id}/{file_id} だけ。種類は、名前ではなく先頭のバイトで判定する。
"""

import io
import os
import re
import struct

import boto3
from botocore.exceptions import ClientError
from pypdf import PdfReader
from pypdf.errors import DependencyError

# 小文字の正規形だけを通す。この 2 つからキーを組み立てる
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
TOOL_NAME_DELIMITER = "___"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
PNG_COLOR_TYPES = {0: "grayscale", 2: "rgb", 3: "palette", 4: "grayscale_alpha", 6: "rgba"}
# 取り出したテキストの上限(文字数)。超えた分は切り、truncated を true にする
MAX_TEXT_CHARS = 60_000
MAX_METADATA_VALUE_CHARS = 500

_s3 = None


class ToolError(Exception):
    """呼び出し側に、そのまま文面を返してよいエラー。"""


class EncryptedPdfError(ToolError):
    """暗号化されていて、中身を開けない PDF。PDF ではある。"""


def _s3_client():
    global _s3
    if _s3 is None:
        _s3 = boto3.client("s3")
    return _s3


def _max_file_bytes() -> int:
    return int(os.environ.get("LIMIT_FILE_MAX_BYTES") or 10 * 1024 * 1024)


def _max_pdf_pages() -> int:
    return int(os.environ.get("LIMIT_PDF_MAX_PAGES") or 20)


def _tool_name(context) -> str:
    try:
        full_name = context.client_context.custom["bedrockAgentCoreToolName"]
    except (AttributeError, KeyError, TypeError):
        raise ToolError("ツールの名前が渡されていない") from None
    if not isinstance(full_name, str):
        raise ToolError("ツールの名前が渡されていない")
    # 名前は「ターゲット名___ツール名」の形で届く
    _, _, name = full_name.rpartition(TOOL_NAME_DELIMITER)
    return name


def _read_file(event: dict) -> bytes:
    thread_id = event.get("thread_id")
    file_id = event.get("file_id")
    for label, value in (("thread_id", thread_id), ("file_id", file_id)):
        if not isinstance(value, str) or not UUID_RE.fullmatch(value):
            raise ToolError(f"{label} が UUID ではない")

    client = _s3_client()
    limit = _max_file_bytes()
    try:
        response = client.get_object(Bucket=os.environ["FILES_BUCKET"], Key=f"threads/{thread_id}/{file_id}")
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
            raise ToolError("ファイルが見つからない") from None
        raise
    if response.get("ContentLength", 0) > limit:
        raise ToolError("ファイルが大きすぎる")
    data = response["Body"].read(limit + 1)
    if len(data) > limit:
        raise ToolError("ファイルが大きすぎる")
    return data


def _detect(data: bytes) -> str:
    if data.startswith(PNG_SIGNATURE):
        return "png"
    # PDF の目印は、先頭の近くにあればよい(前に余分なバイトが付いたファイルがある)
    if b"%PDF-" in data[:1024]:
        return "pdf"
    raise ToolError("PDF でも PNG でもない")


def _open_pdf(data: bytes) -> PdfReader:
    """PDF を開く。暗号化されていて、空のパスワードで開けなければ EncryptedPdfError。"""
    try:
        reader = PdfReader(io.BytesIO(data), strict=False)
        if reader.is_encrypted and not reader.decrypt(""):
            raise EncryptedPdfError("PDF が暗号化されていて、パスワードなしでは読めない")
        return reader
    except ToolError:
        raise
    except DependencyError:
        # 復号に必要なライブラリがない。壊れた PDF とは区別する
        raise EncryptedPdfError("PDF が暗号化されていて、読めない") from None
    except Exception:  # noqa: BLE001
        raise ToolError("PDF として読めない") from None


def _pdf_info(data: bytes) -> dict:
    info: dict = {"type": "pdf", "size_bytes": len(data), "encrypted": False, "page_count": None, "metadata": {}}
    try:
        reader = _open_pdf(data)
    except EncryptedPdfError as e:
        # 開けなくても、暗号化された PDF であることは基本情報として返す
        info["encrypted"] = True
        info["note"] = str(e)
        return info
    info["encrypted"] = bool(reader.is_encrypted)
    try:
        info["page_count"] = len(reader.pages)
        info["pdf_version"] = reader.pdf_header.removeprefix("%PDF-")
        for key, value in (reader.metadata or {}).items():
            info["metadata"][str(key).lstrip("/")[:50]] = str(value)[:MAX_METADATA_VALUE_CHARS]
    except Exception:  # noqa: BLE001 (読めない項目は、空のまま返す)
        pass
    return info


def _png_info(data: bytes) -> dict:
    # シグネチャ 8 バイトのあとに、長さ 13 の IHDR チャンクが続く
    if len(data) < 33 or data[8:16] != b"\x00\x00\x00\x0dIHDR":
        raise ToolError("PNG のヘッダーが壊れている")
    width, height, bit_depth, color_type, _, _, interlace = struct.unpack(">IIBBBBB", data[16:29])
    return {
        "type": "png",
        "size_bytes": len(data),
        "width": width,
        "height": height,
        "bit_depth": bit_depth,
        "color_type": PNG_COLOR_TYPES.get(color_type, f"unknown({color_type})"),
        "interlaced": interlace == 1,
    }


def get_file_info(event: dict) -> dict:
    data = _read_file(event)
    return _pdf_info(data) if _detect(data) == "pdf" else _png_info(data)


def _page_number(event: dict, key: str, default: int) -> int:
    value = event.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ToolError(f"{key} は 1 以上の整数にする")
    return value


def extract_pdf_text(event: dict) -> dict:
    data = _read_file(event)
    if _detect(data) != "pdf":
        raise ToolError("このファイルは PDF ではない")
    reader = _open_pdf(data)
    try:
        page_count = len(reader.pages)
    except Exception:  # noqa: BLE001
        raise ToolError("PDF のページを読めない") from None

    limit = _max_pdf_pages()
    if page_count > limit:
        raise ToolError(f"PDF は {limit} ページまで(このファイルは {page_count} ページ)")

    first = _page_number(event, "first_page", 1)
    last = min(_page_number(event, "last_page", page_count), page_count)
    if first > last:
        raise ToolError("ページの範囲が正しくない")

    pages = []
    remaining = MAX_TEXT_CHARS
    truncated = False
    for number in range(first, last + 1):
        if remaining <= 0:
            truncated = True
            break
        try:
            text = reader.pages[number - 1].extract_text() or ""
        except Exception:  # noqa: BLE001 (1 ページが読めなくても、ほかのページは返す)
            pages.append({"page": number, "text": "", "error": "このページは読めなかった"})
            continue
        if len(text) > remaining:
            text = text[:remaining]
            truncated = True
        remaining -= len(text)
        pages.append({"page": number, "text": text})

    return {"page_count": page_count, "first_page": first, "last_page": last, "truncated": truncated, "pages": pages}


TOOLS = {"get_file_info": get_file_info, "extract_pdf_text": extract_pdf_text}


def handler(event, context):
    try:
        if not isinstance(event, dict):
            raise ToolError("引数がオブジェクトではない")
        tool = TOOLS.get(_tool_name(context))
        if tool is None:
            raise ToolError("知らないツール")
        return tool(event)
    except ToolError as e:
        return {"error": str(e)}
    except Exception as e:  # noqa: BLE001 (詳細はログに残し、呼び出し側には種類だけを返す)
        print(f"tool failed: {type(e).__name__}: {e}")
        return {"error": f"ツールの実行に失敗した ({type(e).__name__})"}

import pytest

import handler

from .conftest import BUCKET, FILE, THREAD, make_context, make_pdf, make_png

ARGS = {"thread_id": THREAD, "file_id": FILE}
EXTRACT = make_context("file-tools___extract_pdf_text")


def test_pdf_info(s3):
    data = make_pdf(["Hello page one", "Second page"], title="Report")
    s3.put(data)
    result = handler.handler(dict(ARGS), make_context())
    assert result["type"] == "pdf"
    assert result["page_count"] == 2
    assert result["encrypted"] is False
    assert result["size_bytes"] == len(data)
    assert result["metadata"]["Title"] == "Report"
    assert result["pdf_version"] == "1.4"


def test_png_info(s3):
    data = make_png(width=640, height=480, bit_depth=8, color_type=6)
    s3.put(data)
    result = handler.handler(dict(ARGS), make_context())
    assert result == {
        "type": "png",
        "size_bytes": len(data),
        "width": 640,
        "height": 480,
        "bit_depth": 8,
        "color_type": "rgba",
        "interlaced": False,
    }


def test_type_is_detected_by_content_not_name(s3):
    s3.put(b"GIF89a" + b"\x00" * 100)
    assert "error" in handler.handler(dict(ARGS), make_context())


def test_extract_text_per_page(s3):
    s3.put(make_pdf(["Hello page one", "Second page", "Third"]))
    result = handler.handler(dict(ARGS), EXTRACT)
    assert result["page_count"] == 3 and result["truncated"] is False
    assert [p["page"] for p in result["pages"]] == [1, 2, 3]
    assert "Hello page one" in result["pages"][0]["text"]
    assert "Second page" in result["pages"][1]["text"]


def test_extract_page_range(s3):
    s3.put(make_pdf(["one", "two", "three"]))
    result = handler.handler({**ARGS, "first_page": 2, "last_page": 9}, EXTRACT)
    assert [p["page"] for p in result["pages"]] == [2, 3]
    assert result["last_page"] == 3


@pytest.mark.parametrize("pages", [{"first_page": 0}, {"last_page": -1}, {"first_page": "1"}, {"first_page": True}])
def test_extract_rejects_bad_page_numbers(s3, pages):
    s3.put(make_pdf(["one"]))
    assert "error" in handler.handler({**ARGS, **pages}, EXTRACT)


def test_extract_rejects_reversed_range(s3):
    s3.put(make_pdf(["one", "two"]))
    assert "error" in handler.handler({**ARGS, "first_page": 2, "last_page": 1}, EXTRACT)


def test_extract_rejects_too_many_pages(s3, monkeypatch):
    monkeypatch.setenv("LIMIT_PDF_MAX_PAGES", "2")
    s3.put(make_pdf(["one", "two", "three"]))
    result = handler.handler(dict(ARGS), EXTRACT)
    assert "error" in result and "pages" not in result


def test_extract_caps_output(s3, monkeypatch):
    monkeypatch.setattr(handler, "MAX_TEXT_CHARS", 10)
    s3.put(make_pdf(["A" * 30, "B" * 30]))
    result = handler.handler(dict(ARGS), EXTRACT)
    assert result["truncated"] is True
    assert sum(len(p["text"]) for p in result["pages"]) <= 10


def test_extract_rejects_png(s3):
    s3.put(make_png())
    assert "error" in handler.handler(dict(ARGS), EXTRACT)


def test_broken_pdf_returns_error(s3):
    s3.put(b"%PDF-1.4\nthis is not a pdf")
    assert "error" in handler.handler(dict(ARGS), EXTRACT)


@pytest.mark.parametrize(
    "args",
    [
        {},
        {"thread_id": THREAD},
        {"thread_id": THREAD, "file_id": "../other"},
        {"thread_id": "../..", "file_id": FILE},
        {"thread_id": THREAD, "file_id": f"{FILE}/../x"},
        {"thread_id": THREAD.replace("1", "A"), "file_id": FILE},
        {"thread_id": THREAD, "file_id": FILE + "\n"},
        {"thread_id": THREAD, "file_id": 1},
        {"thread_id": None, "file_id": FILE},
        # キーを直接渡しても、使われない
        {"thread_id": THREAD, "file_id": "x", "s3_key": f"threads/{THREAD}/{FILE}"},
    ],
)
def test_invalid_ids_never_reach_s3(s3, args):
    # 応答を登録していないので、S3 を呼べば Stubber が例外を出し、別のエラー文になる
    result = handler.handler(args, make_context())
    assert "UUID" in result["error"]


def test_reads_exactly_the_thread_key(s3):
    other_thread = "22222222-2222-4222-8222-222222222222"
    s3.put(make_png(), thread_id=other_thread)
    # 余分な引数(s3_key、bucket)は無視され、threads/{thread_id}/{file_id} だけを読む
    result = handler.handler(
        {"thread_id": other_thread, "file_id": FILE, "s3_key": "threads/x/y", "bucket": "evil"}, make_context()
    )
    assert result["type"] == "png"


def test_missing_object(s3):
    s3.stubber.add_client_error(
        "get_object", "NoSuchKey", expected_params={"Bucket": BUCKET, "Key": f"threads/{THREAD}/{FILE}"}
    )
    assert handler.handler(dict(ARGS), make_context()) == {"error": "ファイルが見つからない"}


def test_too_large_file(s3, monkeypatch):
    monkeypatch.setenv("LIMIT_FILE_MAX_BYTES", "10")
    s3.put(make_png())
    assert "error" in handler.handler(dict(ARGS), make_context())


@pytest.mark.parametrize("name", ["file-tools___unknown", "get_file_info_x", ""])
def test_unknown_tool(s3, name):
    assert "error" in handler.handler(dict(ARGS), make_context(name))


def test_missing_context(s3):
    assert "error" in handler.handler(dict(ARGS), object())


def test_tool_name_without_prefix_is_accepted(s3):
    s3.put(make_png())
    assert handler.handler(dict(ARGS), make_context("get_file_info"))["type"] == "png"


def make_encrypted_pdf(user_password, algorithm="RC4-128"):
    import io

    from pypdf import PdfReader, PdfWriter

    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(make_pdf(["secret text"]))))
    writer.encrypt(user_password=user_password, owner_password="owner", algorithm=algorithm)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def test_encrypted_pdf_with_password(s3):
    data = make_encrypted_pdf("pw")
    s3.put(data)
    info = handler.handler(dict(ARGS), make_context())
    assert info["type"] == "pdf" and info["encrypted"] is True

    s3.put(data)
    assert "error" in handler.handler(dict(ARGS), EXTRACT)


def test_encrypted_pdf_with_empty_password_is_readable(s3):
    data = make_encrypted_pdf("")
    s3.put(data)
    info = handler.handler(dict(ARGS), make_context())
    assert info["encrypted"] is True and info["page_count"] == 1

    s3.put(data)
    result = handler.handler(dict(ARGS), EXTRACT)
    assert "secret text" in result["pages"][0]["text"]


@pytest.mark.parametrize("algorithm", ["AES-128", "AES-256"])
def test_aes_encrypted_pdf_with_empty_password_is_readable(s3, algorithm):
    data = make_encrypted_pdf("", algorithm)
    s3.put(data)
    info = handler.handler(dict(ARGS), make_context())
    assert info["type"] == "pdf" and info["encrypted"] is True and info["page_count"] == 1

    s3.put(data)
    assert "secret text" in handler.handler(dict(ARGS), EXTRACT)["pages"][0]["text"]


@pytest.mark.parametrize("algorithm", ["AES-128", "AES-256"])
def test_aes_encrypted_pdf_with_password_is_reported_as_encrypted(s3, algorithm):
    data = make_encrypted_pdf("pw", algorithm)
    s3.put(data)
    info = handler.handler(dict(ARGS), make_context())
    assert info["type"] == "pdf" and info["encrypted"] is True and info["page_count"] is None
    assert "error" not in info

    s3.put(data)
    result = handler.handler(dict(ARGS), EXTRACT)
    assert "暗号化" in result["error"]


def test_missing_crypto_library_is_reported_as_encrypted_not_unreadable(s3, monkeypatch):
    from pypdf.errors import DependencyError

    def no_crypto(*args, **kwargs):
        raise DependencyError("cryptography>=3.1 is required for AES algorithm")

    monkeypatch.setattr(handler, "PdfReader", no_crypto)
    data = make_pdf(["x"])
    s3.put(data)
    info = handler.handler(dict(ARGS), make_context())
    assert info["type"] == "pdf" and info["encrypted"] is True and "error" not in info

    s3.put(data)
    assert "暗号化" in handler.handler(dict(ARGS), EXTRACT)["error"]

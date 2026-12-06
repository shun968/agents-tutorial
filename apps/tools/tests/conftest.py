import io
import struct
import zlib
from types import SimpleNamespace

import boto3
import pytest
from botocore.stub import Stubber

import handler

THREAD = "11111111-1111-4111-8111-111111111111"
FILE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
BUCKET = "test-bucket"


def make_pdf(page_texts, title="Sample"):
    """テキストを 1 行ずつ持つ、小さな PDF を組み立てる。"""
    objects = []  # 1 から始まる番号の順

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    font = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    pages_id = len(objects) + 1 + 2 * len(page_texts)
    kids = []
    for text in page_texts:
        stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode()
        content = add(b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream")
        kids.append(
            add(
                b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] /Contents %d 0 R "
                b"/Resources << /Font << /F1 %d 0 R >> >> >>" % (pages_id, content, font)
            )
        )
    assert add(
        b"<< /Type /Pages /Kids [%s] /Count %d >>" % (b" ".join(b"%d 0 R" % k for k in kids), len(kids))
    ) == pages_id
    catalog = add(b"<< /Type /Catalog /Pages %d 0 R >>" % pages_id)
    info = add(b"<< /Title (%s) /Producer (test) >>" % title.encode())

    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(out.tell())
        out.write(b"%d 0 obj\n" % number + body + b"\nendobj\n")
    xref = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1))
    for offset in offsets:
        out.write(b"%010d 00000 n \n" % offset)
    out.write(
        b"trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n"
        % (len(objects) + 1, catalog, info, xref)
    )
    return out.getvalue()


def make_png(width=3, height=2, bit_depth=8, color_type=6):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x00" * (width * 4) for _ in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def make_context(tool_name="file-tools___get_file_info"):
    return SimpleNamespace(client_context=SimpleNamespace(custom={"bedrockAgentCoreToolName": tool_name}))


@pytest.fixture
def s3(monkeypatch):
    """S3 のクライアントを、botocore の Stubber で差し替える。通信はしない。"""
    monkeypatch.setenv("FILES_BUCKET", BUCKET)
    monkeypatch.setenv("LIMIT_PDF_MAX_PAGES", "20")
    client = boto3.client(
        "s3", region_name="ap-northeast-1", aws_access_key_id="test", aws_secret_access_key="test"
    )
    stubber = Stubber(client)
    monkeypatch.setattr(handler, "_s3", client)

    def put(data: bytes, thread_id=THREAD, file_id=FILE):
        # 期待したバケットとキー以外で呼ばれると、Stubber が失敗させる
        stubber.add_response(
            "get_object",
            {"Body": io.BytesIO(data), "ContentLength": len(data)},
            {"Bucket": BUCKET, "Key": f"threads/{thread_id}/{file_id}"},
        )

    with stubber:
        yield SimpleNamespace(put=put, stubber=stubber)
        stubber.assert_no_pending_responses()

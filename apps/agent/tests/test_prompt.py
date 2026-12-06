import json
import struct
import zlib

from checker import prompt
from checker.payload import parse_payload

from .conftest import PNG, THREAD, make_payload

SECOND_PNG = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"


def chunk(kind, data, crc=None):
    crc = zlib.crc32(kind + data) if crc is None else crc
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", crc)


def make_png(width=4, height=4, idat=None, iend=True, padding=0):
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x00" * (width * 3) for _ in range(height))
    idat = zlib.compress(raw) if idat is None else idat
    data = prompt.PNG_SIGNATURE + chunk(b"IHDR", ihdr)
    if padding:
        data += chunk(b"tEXt", b"k\x00" + b"x" * padding)
    data += chunk(b"IDAT", idat)
    return data + (chunk(b"IEND", b"") if iend else b"")


def test_valid_png_is_decodable():
    assert prompt.png_is_decodable(make_png())
    # IDAT が複数に分かれていてもよい
    body = zlib.compress(b"\x00" * 13 * 4)
    split = prompt.PNG_SIGNATURE + chunk(b"IHDR", struct.pack(">IIBBBBB", 4, 4, 8, 2, 0, 0, 0))
    split += chunk(b"IDAT", body[:5]) + chunk(b"IDAT", body[5:]) + chunk(b"IEND", b"")
    assert prompt.png_is_decodable(split)


def test_corrupt_png_is_rejected():
    good = make_png()
    cases = {
        "not png": b"hello" * 20,
        "header only": good[:33],
        "garbage body": good[:33] + b"\x00" * 50,
        "bad zlib": make_png(idat=b"not zlib data at all"),
        "truncated zlib": make_png(idat=zlib.compress(b"\x00" * 5000)[:-6]),
        "no IEND": make_png(iend=False),
        "truncated file": good[:-5],
        "bad crc": good[:33] + chunk(b"IDAT", zlib.compress(b"\x00" * 52), crc=1) + chunk(b"IEND", b""),
        "no IDAT": good[:33] + chunk(b"IEND", b""),
        "zero width": make_png(width=0),
    }
    for name, data in cases.items():
        assert prompt.png_check(data) == "broken", name


def test_inflated_size_is_bounded(monkeypatch):
    monkeypatch.setattr(prompt, "MAX_INFLATED_BYTES", 1000)
    # 展開の上限に当たったものは、壊れているのではなく、大きすぎる
    assert prompt.png_check(make_png(idat=zlib.compress(b"\x00" * 5_000_000))) == "too_large"


def listing_of(content):
    text = content[0]["text"]
    return json.loads(text[text.index("[") : text.index("\n\n# 指示")])


def test_corrupt_png_is_not_attached_and_model_is_told(request_obj):
    content = prompt.build_user_content(request_obj, lambda f, limit: make_png(idat=b"broken"))
    assert not any("image" in block for block in content)
    png = [item for item in listing_of(content) if item["file_id"] == PNG][0]
    assert png["image_attached"] is False and "復号できなかった" in png["image_note"]


def test_valid_png_is_attached(request_obj):
    content = prompt.build_user_content(request_obj, lambda f, limit: make_png())
    assert len([b for b in content if "image" in b]) == 1
    png = [item for item in listing_of(content) if item["file_id"] == PNG][0]
    assert png["image_attached"] is True and "image_note" not in png


def test_total_image_size_is_capped(monkeypatch):
    payload = make_payload()
    payload["files"].append(
        {
            "file_id": SECOND_PNG,
            "name": "c.png",
            "content_type": "image/png",
            "size_bytes": 456,
            "s3_key": f"threads/{THREAD}/{SECOND_PNG}",
        }
    )
    request = parse_payload(payload)
    data = make_png(padding=1000)
    monkeypatch.setattr(prompt, "MAX_TOTAL_IMAGE_BYTES", len(data) + 10)

    content = prompt.build_user_content(request, lambda f, limit: data)
    assert len([b for b in content if "image" in b]) == 1
    items = {item["file_id"]: item for item in listing_of(content)}
    assert items[PNG]["image_attached"] is True
    assert items[SECOND_PNG]["image_attached"] is False and "合計" in items[SECOND_PNG]["image_note"]


def test_load_failure_and_oversize_are_noted(request_obj):
    def fail(f, limit):
        raise RuntimeError("s3 down")

    png = [i for i in listing_of(prompt.build_user_content(request_obj, fail)) if i["file_id"] == PNG][0]
    assert png["image_attached"] is False and "image_note" in png

    png = [i for i in listing_of(prompt.build_user_content(request_obj, lambda f, limit: None)) if i["file_id"] == PNG][0]
    assert png["image_attached"] is False and "大きすぎる" in png["image_note"]


def test_well_formed_oversize_png_is_too_large_not_broken(request_obj):
    tall = make_png(width=12, height=9000)  # 正しい PNG だが、縦が 8000 px を超える
    assert prompt.png_size(tall) == (12, 9000)
    assert prompt.png_check(tall) == "too_large"

    content = prompt.build_user_content(request_obj, lambda f, limit: tall)
    assert not any("image" in block for block in content)
    png = [item for item in listing_of(content) if item["file_id"] == PNG][0]
    assert png["image_attached"] is False
    assert png["image_note"] == prompt.NOTE_TOO_LARGE and "復号" not in png["image_note"]


def test_oversize_png_with_broken_body_is_broken():
    assert prompt.png_check(make_png(width=12, height=9000, idat=b"junk")) == "broken"

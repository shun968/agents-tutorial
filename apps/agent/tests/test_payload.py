import pytest

from checker.payload import PayloadError, parse_payload

from .conftest import OTHER_THREAD, PDF, THREAD, make_payload


def test_valid_payload():
    request = parse_payload(make_payload())
    assert request.thread_id == THREAD
    assert [f.kind for f in request.files] == ["pdf", "png"]
    assert request.files[0].sandbox_path == f"{PDF}.pdf"


def test_files_may_be_omitted():
    payload = make_payload()
    del payload["files"]
    assert parse_payload(payload).files == ()


@pytest.mark.parametrize(
    "overrides",
    [
        {"thread_id": "not-a-uuid"},
        {"thread_id": "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"},
        {"thread_id": f"{THREAD}/../x"},
        {"run_id": None},
        {"instruction": ""},
        {"instruction": "   "},
        {"instruction": "x" * 4001},
        {"instruction": 1},
        {"files": "x"},
        {"files": [1]},
    ],
)
def test_invalid_top_level(overrides):
    with pytest.raises(PayloadError):
        parse_payload(make_payload(**overrides))


@pytest.mark.parametrize("payload", [None, [], "x"])
def test_not_an_object(payload):
    with pytest.raises(PayloadError):
        parse_payload(payload)


@pytest.mark.parametrize(
    "change",
    [
        {"file_id": "../etc"},
        {"name": ""},
        {"content_type": "image/jpeg"},
        {"size_bytes": -1},
        {"size_bytes": True},
        # ほかのスレッドのキー
        {"s3_key": f"threads/{OTHER_THREAD}/{PDF}"},
        {"s3_key": f"threads/{THREAD}/{PDF}/../x"},
        {"s3_key": None},
    ],
)
def test_invalid_file(change):
    payload = make_payload()
    payload["files"][0].update(change)
    with pytest.raises(PayloadError):
        parse_payload(payload)


def test_duplicate_file_id():
    payload = make_payload()
    payload["files"].append(dict(payload["files"][0]))
    with pytest.raises(PayloadError):
        parse_payload(payload)

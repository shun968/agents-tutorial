import pytest

from checker.payload import parse_payload

THREAD = "11111111-1111-4111-8111-111111111111"
OTHER_THREAD = "22222222-2222-4222-8222-222222222222"
RUN = "33333333-3333-4333-8333-333333333333"
PDF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
PNG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
STRANGER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"


def make_payload(**overrides):
    payload = {
        "thread_id": THREAD,
        "run_id": RUN,
        "instruction": "ページ数を確かめて",
        "files": [
            {
                "file_id": PDF,
                "name": "a.pdf",
                "content_type": "application/pdf",
                "size_bytes": 123,
                "s3_key": f"threads/{THREAD}/{PDF}",
            },
            {
                "file_id": PNG,
                "name": "b.png",
                "content_type": "image/png",
                "size_bytes": 456,
                "s3_key": f"threads/{THREAD}/{PNG}",
            },
        ],
    }
    payload.update(overrides)
    return payload


@pytest.fixture
def request_obj():
    return parse_payload(make_payload())

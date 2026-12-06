import json

import pytest
from botocore.credentials import ReadOnlyCredentials

from checker.gateway import GatewayClient, GatewayError

URL = "https://gw-abc.gateway.bedrock-agentcore.ap-northeast-1.amazonaws.com/mcp"


def make(status=200, content_type="application/json", body=None):
    seen = {}

    def http_post(url, data, headers):
        seen.update(url=url, data=json.loads(data), headers=headers)
        return status, content_type, body

    client = GatewayClient(
        URL, "ap-northeast-1", lambda: ReadOnlyCredentials("AKIDEXAMPLE", "secret", "token"), "2025-11-25", http_post
    )
    return client, seen


def rpc(result):
    return json.dumps({"jsonrpc": "2.0", "id": "call-1", "result": result}).encode()


def test_call_tool_signs_and_parses():
    client, seen = make(body=rpc({"content": [{"type": "text", "text": '{"pages": 2}'}], "isError": False}))
    assert client.call_tool("file-tools___get_file_info", {"thread_id": "t", "file_id": "f"}) == '{"pages": 2}'

    assert seen["url"] == URL
    assert seen["data"]["method"] == "tools/call"
    assert seen["data"]["params"] == {
        "name": "file-tools___get_file_info",
        "arguments": {"thread_id": "t", "file_id": "f"},
    }
    auth = seen["headers"]["Authorization"]
    assert auth.startswith("AWS4-HMAC-SHA256 ")
    assert "/ap-northeast-1/bedrock-agentcore/aws4_request" in auth
    assert seen["headers"]["X-Amz-Security-Token"] == "token"
    assert seen["headers"]["MCP-Protocol-Version"] == "2025-11-25"


def test_sse_response():
    body = b"event: message\ndata: " + rpc({"content": [{"type": "text", "text": "ok"}]}) + b"\n\n"
    client, _ = make(content_type="text/event-stream", body=body)
    assert client.call_tool("x", {}) == "ok"


@pytest.mark.parametrize(
    "kwargs",
    [
        {"status": 403, "body": b"{}"},
        {"body": b"not json"},
        {"body": json.dumps({"jsonrpc": "2.0", "id": "1", "error": {"code": -32602, "message": "bad"}}).encode()},
        {"body": rpc({"content": [{"type": "text", "text": "boom"}], "isError": True})},
        {"content_type": "text/event-stream", "body": b": ping\n\n"},
    ],
)
def test_errors(kwargs):
    client, _ = make(**kwargs)
    with pytest.raises(GatewayError):
        client.call_tool("x", {})


def test_rejects_non_https_url():
    with pytest.raises(GatewayError):
        GatewayClient("http://example.com/mcp", "ap-northeast-1", lambda: None, "v")
    with pytest.raises(GatewayError):
        GatewayClient("file:///etc/passwd", "ap-northeast-1", lambda: None, "v")


def test_long_json_result_is_truncated_structurally():
    from checker.gateway import fit_result

    pages = [{"page": n, "text": "あ" * 5000} for n in range(1, 11)]
    # Gateway が日本語を \\uXXXX の形で返しても、戻してから測る
    escaped = json.dumps({"page_count": 10, "pages": pages})
    assert len(escaped) > 120_000
    restored = json.loads(fit_result(escaped, 120_000))
    assert restored["pages"] == pages and "truncated" not in restored

    fitted = fit_result(escaped, 20_000)
    assert len(fitted) <= 20_000
    data = json.loads(fitted)  # JSON のまま
    assert data["truncated"] is True and data["page_count"] == 10
    assert len(data["pages"]) == 10 and all(len(p["text"]) < 5000 for p in data["pages"])


def test_long_non_json_result_gets_notice():
    from checker.gateway import TRUNCATION_NOTICE, fit_result

    fitted = fit_result("x" * 500, 200)
    assert len(fitted) == 200 and fitted.endswith(TRUNCATION_NOTICE)
    assert fit_result("short", 200) == "short"


def test_call_tool_applies_truncation(monkeypatch):
    from checker import gateway

    monkeypatch.setattr(gateway, "MAX_RESULT_CHARS", 300)
    text = json.dumps({"pages": [{"page": 1, "text": "y" * 5000}]})
    client, _ = make(body=rpc({"content": [{"type": "text", "text": text}]}))
    data = json.loads(client.call_tool("x", {}))
    assert data["truncated"] is True

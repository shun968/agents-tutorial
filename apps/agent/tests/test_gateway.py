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

"""AgentCore Gateway(MCP)の呼び出し。受信の認証は IAM なので、SigV4 で署名する。

MCP のライブラリは使わず、tools/call の JSON-RPC を 1 回の POST で送る。
"""

import json
import urllib.error
import urllib.request

from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

SIGNING_SERVICE = "bedrock-agentcore"
TIMEOUT_SECONDS = 90
MAX_RESULT_CHARS = 120_000


class GatewayError(RuntimeError):
    pass


def _http_post(url: str, body: bytes, headers: dict[str, str]) -> tuple[int, str, bytes]:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:  # noqa: S310 (https だけを通す)
            return response.status, response.headers.get("Content-Type", ""), response.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type", ""), e.read()


def _parse_body(content_type: str, raw: bytes) -> dict:
    text = raw.decode("utf-8", errors="replace")
    if "text/event-stream" in content_type:
        # SSE で返った場合は、result か error を持つ data 行を探す
        for line in text.splitlines():
            if line.startswith("data:"):
                try:
                    message = json.loads(line[5:].strip())
                except ValueError:
                    continue
                if isinstance(message, dict) and ("result" in message or "error" in message):
                    return message
        raise GatewayError("Gateway の応答に結果がない")
    try:
        message = json.loads(text)
    except ValueError as e:
        raise GatewayError("Gateway の応答が JSON ではない") from e
    if not isinstance(message, dict):
        raise GatewayError("Gateway の応答の形が想定と違う")
    return message


TRUNCATION_NOTICE = "\n…(結果が長いため、ここで切った。JSON としては不完全)"


def _clip_strings(value, budget: int):
    """文字列の値を budget 文字までに切る。切ったかどうかも返す。"""
    if isinstance(value, str):
        return (value[:budget], True) if len(value) > budget else (value, False)
    if isinstance(value, list):
        pairs = [_clip_strings(v, budget) for v in value]
        return [p[0] for p in pairs], any(p[1] for p in pairs)
    if isinstance(value, dict):
        pairs = {k: _clip_strings(v, budget) for k, v in value.items()}
        return {k: p[0] for k, p in pairs.items()}, any(p[1] for p in pairs.values())
    return value, False


def fit_result(text: str, limit: int) -> str:
    """ツールの結果を limit 文字に収める。JSON なら、形を保ったまま文字列の値を切り、truncated を立てる。"""
    try:
        data = json.loads(text)
    except ValueError:
        data = None
    if isinstance(data, dict):
        # \uXXXX の形で届いた日本語を戻す。これだけで収まることが多い
        text = json.dumps(data, ensure_ascii=False)
        budget = limit
        while len(text) > limit and budget >= 100:
            budget //= 2
            clipped, _ = _clip_strings(data, budget)
            clipped["truncated"] = True
            text = json.dumps(clipped, ensure_ascii=False)
    if len(text) > limit:
        text = text[: limit - len(TRUNCATION_NOTICE)] + TRUNCATION_NOTICE
    return text


class GatewayClient:
    def __init__(self, url: str, region: str, credentials_provider, protocol_version: str, http_post=_http_post):
        if not url.startswith("https://"):
            raise GatewayError("GATEWAY_URL は https にする")
        self._url = url
        self._region = region
        self._credentials_provider = credentials_provider
        self._protocol_version = protocol_version
        self._http_post = http_post
        self._seq = 0

    def call_tool(self, name: str, arguments: dict) -> str:
        """ツールを呼び、結果のテキストを返す。"""
        self._seq += 1
        body = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": f"call-{self._seq}",
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments},
            }
        ).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": self._protocol_version,
        }
        request = AWSRequest(method="POST", url=self._url, data=body, headers=headers)
        SigV4Auth(self._credentials_provider(), SIGNING_SERVICE, self._region).add_auth(request)

        status, content_type, raw = self._http_post(self._url, body, dict(request.headers.items()))
        if status != 200:
            raise GatewayError(f"Gateway が HTTP {status} を返した")

        message = _parse_body(content_type, raw)
        if "error" in message:
            detail = message["error"].get("message") if isinstance(message["error"], dict) else None
            raise GatewayError(f"Gateway がエラーを返した: {detail or '詳細なし'}")

        result = message.get("result") or {}
        texts = [c.get("text", "") for c in result.get("content", []) if isinstance(c, dict) and c.get("type") == "text"]
        text = "\n".join(texts)
        if result.get("isError"):
            raise GatewayError(f"ツールが失敗した: {text[:500]}")
        return fit_result(text, MAX_RESULT_CHARS)

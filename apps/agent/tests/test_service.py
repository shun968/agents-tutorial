import io
import struct
import zlib
from types import SimpleNamespace

import pytest

from checker import service
from checker.config import Settings
from checker.payload import parse_payload

from .conftest import PDF, PNG, RUN, THREAD, make_payload

SETTINGS = Settings(
    region="ap-northeast-1",
    model_id="jp.anthropic.claude-haiku-5-5",
    memory_id="mem-1",
    gateway_url="https://gw.example.com/mcp",
    gateway_target="file-tools",
    mcp_protocol_version="2025-11-25",
    code_interpreter_id="ci-1",
    files_bucket="bucket",
    code_runs_limit=5,
)


def png_bytes(width=2, height=3):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IEND", b"")


class FakeAgentCore:
    def __init__(self):
        self.created = []
        self.stopped = []

    def list_events(self, **kwargs):
        return {"events": []}

    def create_event(self, **kwargs):
        self.created.append(kwargs)

    def start_code_interpreter_session(self, **kwargs):
        return {"sessionId": "s-1"}

    def invoke_code_interpreter(self, **kwargs):
        return {"stream": [{"result": {"content": [], "structuredContent": {"stdout": "1"}, "isError": False}}]}

    def stop_code_interpreter_session(self, **kwargs):
        self.stopped.append(kwargs)


class FakeS3:
    def __init__(self):
        self.keys = []

    def get_object(self, Bucket, Key):
        self.keys.append(Key)
        return {"Body": io.BytesIO(png_bytes())}


class FakeSession:
    def __init__(self):
        self.agentcore = FakeAgentCore()
        self.s3 = FakeS3()

    def client(self, name, **kwargs):
        return {"bedrock-agentcore": self.agentcore, "s3": self.s3}[name]


@pytest.fixture(autouse=True)
def no_real_model(monkeypatch):
    monkeypatch.setattr(service, "BedrockModel", lambda **kwargs: SimpleNamespace(**kwargs))


def run(session, agent_call):
    captured = {}

    def factory(**kwargs):
        captured.update(kwargs)

        def call(content):
            captured["content"] = content
            return agent_call(kwargs)

        return call

    request = parse_payload(make_payload())
    return service.run_agent(request, SETTINGS, session=session, agent_factory=factory), captured


def test_run_agent_success():
    session = FakeSession()

    def agent_call(kwargs):
        # run_python を 1 回使う
        by_name = {t.tool_name: t for t in kwargs["tools"]}
        by_name["run_python"](code="print(1)")
        return SimpleNamespace(
            message={"content": [{"reasoningContent": {}}, {"text": "結論: 2 ページ"}, {"toolUse": {}}]}
        )

    text, captured = run(session, agent_call)
    assert text == "結論: 2 ページ"

    # 指示と一覧がテキストに入り、PNG は画像としても渡る。PDF は直接は渡さない
    assert "ページ数を確かめて" in captured["content"][0]["text"]
    assert PDF in captured["content"][0]["text"]
    images = [b for b in captured["content"] if "image" in b]
    assert len(images) == 1 and images[0]["image"]["format"] == "png"
    assert not any("document" in b for b in captured["content"])
    # 読んだのは、このスレッドのキーだけ
    assert set(session.s3.keys) == {f"threads/{THREAD}/{PNG}", f"threads/{THREAD}/{PDF}"}

    # 記憶に残し、セッションを止める
    created = session.agentcore.created[0]
    assert created["sessionId"] == THREAD and created["clientToken"] == RUN
    assert session.agentcore.stopped == [{"codeInterpreterIdentifier": "ci-1", "sessionId": "s-1"}]


def test_failure_stops_session_and_skips_memory():
    session = FakeSession()

    def agent_call(kwargs):
        {t.tool_name: t for t in kwargs["tools"]}["run_python"](code="1")
        raise RuntimeError("model failed")

    with pytest.raises(RuntimeError):
        run(session, agent_call)
    assert session.agentcore.created == []
    assert len(session.agentcore.stopped) == 1


def test_handle_rejects_bad_payload_before_any_aws_call(monkeypatch):
    monkeypatch.setattr(service, "run_agent", lambda *a, **k: pytest.fail("must not run"))
    result = service.handle(make_payload(thread_id="x"))
    assert set(result) == {"error"}


def test_handle_wraps_result_and_errors(monkeypatch):
    for name in ["MEMORY_ID", "GATEWAY_URL", "CODE_INTERPRETER_ID", "FILES_BUCKET"]:
        monkeypatch.setenv(name, "https://gw.example.com/mcp" if name == "GATEWAY_URL" else "x")
    monkeypatch.setattr(service, "run_agent", lambda request, settings: "ok")
    assert service.handle(make_payload()) == {"result": "ok"}

    def boom(request, settings):
        raise RuntimeError("secret detail")

    monkeypatch.setattr(service, "run_agent", boom)
    result = service.handle(make_payload())
    assert set(result) == {"error"} and "secret detail" not in result["error"]


def test_handle_reports_missing_env(monkeypatch):
    monkeypatch.delenv("MEMORY_ID", raising=False)
    assert set(service.handle(make_payload())) == {"error"}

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
    raw = b"".join(b"\x00" + b"\x00" * (width * 3) for _ in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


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


def run(session, agent_call, **run_kwargs):
    captured = {"contents": []}

    def factory(**kwargs):
        captured.update(kwargs)

        def call(content, **call_kwargs):
            captured["content"] = content
            captured["contents"].append(content)
            captured["call_kwargs"] = call_kwargs
            return agent_call(kwargs)

        return call

    request = parse_payload(make_payload())
    text = service.run_agent(request, SETTINGS, session=session, agent_factory=factory, **run_kwargs)
    return text, captured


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
    monkeypatch.setattr(service, "run_agent", lambda request, settings, **kwargs: "ok")
    assert service.handle(make_payload()) == {"result": "ok"}

    def boom(request, settings, **kwargs):
        raise RuntimeError("secret detail")

    monkeypatch.setattr(service, "run_agent", boom)
    result = service.handle(make_payload())
    assert set(result) == {"error"} and "secret detail" not in result["error"]


def test_handle_reports_missing_env(monkeypatch):
    monkeypatch.delenv("MEMORY_ID", raising=False)
    assert set(service.handle(make_payload())) == {"error"}


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


def tools_by_name(kwargs):
    return {t.tool_name: t for t in kwargs["tools"]}


def test_deadline_refuses_tools_skips_memory_and_raises_timeout():
    from checker.limits import Deadline, RunTimeout

    session, clock = FakeSession(), Clock()
    outputs = []

    def agent_call(kwargs):
        tools = tools_by_name(kwargs)
        clock.now = 300.0  # 締め切り(270 秒)を過ぎた
        outputs.append(tools["run_python"](code="1"))
        outputs.append(tools["get_file_info"](file_id=PDF))
        outputs.append(tools["extract_pdf_text"](file_id=PDF))
        return SimpleNamespace(stop_reason="end_turn", message={"content": [{"text": "途中の結果"}]})

    with pytest.raises(RunTimeout):
        run(session, agent_call, deadline=Deadline(270, clock))
    assert all("制限時間" in o for o in outputs)
    assert session.agentcore.created == []
    assert session.agentcore.stopped == []  # セッションは始まっていない


def test_handle_returns_timeout_error(monkeypatch):
    from checker.limits import RunTimeout

    for name in ["MEMORY_ID", "GATEWAY_URL", "CODE_INTERPRETER_ID", "FILES_BUCKET"]:
        monkeypatch.setenv(name, "https://gw.example.com/mcp" if name == "GATEWAY_URL" else "x")

    def timeout(request, settings, **kwargs):
        raise RunTimeout("deadline exceeded")

    monkeypatch.setattr(service, "run_agent", timeout)
    result = service.handle(make_payload())
    assert set(result) == {"error"} and "タイムアウト" in result["error"]

    def limit(request, settings, **kwargs):
        raise service.RunLimitReached("limit_turns")

    monkeypatch.setattr(service, "run_agent", limit)
    assert set(service.handle(make_payload())) == {"error"}


def test_settings_read_limits_from_env(monkeypatch):
    from checker.config import load_settings

    for name in ["MEMORY_ID", "GATEWAY_URL", "CODE_INTERPRETER_ID", "FILES_BUCKET"]:
        monkeypatch.setenv(name, "x")
    assert (load_settings().run_deadline_seconds, load_settings().tool_calls_limit) == (270.0, 15)
    monkeypatch.setenv("RUN_DEADLINE_SECONDS", "30")
    monkeypatch.setenv("LIMIT_TOOL_CALLS", "4")
    monkeypatch.setenv("LIMIT_MODEL_TURNS", "6")
    settings = load_settings()
    assert (settings.run_deadline_seconds, settings.tool_calls_limit, settings.model_turns_limit) == (30.0, 4, 6)


def test_turn_limit_is_passed_and_limit_stop_is_an_error():
    session = FakeSession()
    with pytest.raises(service.RunLimitReached):
        run(session, lambda kwargs: SimpleNamespace(stop_reason="limit_turns", message={"content": []}))
    assert session.agentcore.created == []

    _, captured = run(session, lambda kwargs: SimpleNamespace(stop_reason="end_turn", message={"content": [{"text": "ok"}]}))
    assert captured["call_kwargs"] == {"limits": {"turns": 20, "total_tokens": 600_000}}


def validation_error():
    from botocore.exceptions import ClientError

    return ClientError({"Error": {"Code": "ValidationException", "Message": "Could not process image"}}, "ConverseStream")


def test_retries_once_without_images_on_validation_error():
    session = FakeSession()
    attempts = []

    def agent_call(kwargs):
        attempts.append(1)
        if len(attempts) == 1:
            raise RuntimeError("wrapped") from validation_error()
        return SimpleNamespace(stop_reason="end_turn", message={"content": [{"text": "画像なしの結果"}]})

    text, captured = run(session, agent_call)
    assert text == "画像なしの結果" and len(attempts) == 2
    assert any("image" in b for b in captured["contents"][0])
    assert not any("image" in b for b in captured["contents"][1])
    assert '"image_attached": false' in captured["contents"][1][0]["text"]


def test_no_retry_for_other_errors_or_second_failure():
    session = FakeSession()
    attempts = []

    def other(kwargs):
        attempts.append(1)
        raise RuntimeError("throttled")

    with pytest.raises(RuntimeError):
        run(session, other)
    assert len(attempts) == 1

    def always_invalid(kwargs):
        attempts.append(1)
        raise validation_error()

    attempts.clear()
    with pytest.raises(Exception):
        run(session, always_invalid)
    assert len(attempts) == 2


def test_failure_after_deadline_is_reported_as_timeout():
    from checker.limits import Deadline, RunTimeout

    session, clock = FakeSession(), Clock()

    def agent_call(kwargs):
        clock.now = 300.0
        raise RuntimeError("wrapped hook error")

    with pytest.raises(RunTimeout):
        run(session, agent_call, deadline=Deadline(270, clock))
    assert session.agentcore.created == []


def test_agent_gets_deadline_hook():
    from checker.limits import DeadlineHook

    _, captured = run(FakeSession(), lambda kwargs: SimpleNamespace(stop_reason="end_turn", message={"content": [{"text": "ok"}]}))
    assert isinstance(captured["hooks"][0], DeadlineHook)


def test_retry_carries_turns_and_tokens_already_used():
    session = FakeSession()
    seen_limits = []

    def factory(**kwargs):
        hook = kwargs["hooks"][0]

        class FakeAgent:
            event_loop_metrics = SimpleNamespace(accumulated_usage={"totalTokens": 0})

            def __call__(self, content, limits):
                seen_limits.append(dict(limits))
                if len(seen_limits) == 1:
                    # 1 回目の試みで、3 ターンと 1000 トークンを使ってから断られる
                    hook.turns += 3
                    self.event_loop_metrics.accumulated_usage["totalTokens"] = 1000
                    raise validation_error()
                return SimpleNamespace(stop_reason="end_turn", message={"content": [{"text": "ok"}]})

        return FakeAgent()

    request = parse_payload(make_payload())
    assert service.run_agent(request, SETTINGS, session=session, agent_factory=factory) == "ok"
    assert seen_limits == [
        {"turns": 20, "total_tokens": 600_000},
        {"turns": 17, "total_tokens": 599_000},
    ]


def test_retry_is_refused_when_first_attempt_used_up_the_caps():
    import dataclasses

    settings = dataclasses.replace(SETTINGS, total_tokens_limit=1000)
    calls = []

    def factory(**kwargs):
        class FakeAgent:
            event_loop_metrics = SimpleNamespace(accumulated_usage={"totalTokens": 1000})

            def __call__(self, content, limits):
                calls.append(1)
                raise validation_error()

        return FakeAgent()

    with pytest.raises(service.RunLimitReached) as raised:
        service.run_agent(parse_payload(make_payload()), settings, session=FakeSession(), agent_factory=factory)
    assert "total_tokens" in str(raised.value) and len(calls) == 1


def test_token_limit_stop_gives_a_clear_error(monkeypatch):
    for name in ["MEMORY_ID", "GATEWAY_URL", "CODE_INTERPRETER_ID", "FILES_BUCKET"]:
        monkeypatch.setenv(name, "https://gw.example.com/mcp" if name == "GATEWAY_URL" else "x")
    session = FakeSession()
    with pytest.raises(service.RunLimitReached):
        run(session, lambda kwargs: SimpleNamespace(stop_reason="limit_total_tokens", message={"content": []}))
    assert session.agentcore.created == []

    def stop(request, settings, **kwargs):
        raise service.RunLimitReached("limit_total_tokens")

    monkeypatch.setattr(service, "run_agent", stop)
    result = service.handle(make_payload())
    assert set(result) == {"error"} and "トークン" in result["error"]

    from checker.config import load_settings

    assert load_settings().total_tokens_limit == 600_000
    monkeypatch.setenv("LIMIT_TOTAL_TOKENS", "1234")
    assert load_settings().total_tokens_limit == 1234


# ---- usage(費用の見積もりのために、応答に付けるトークン数)


def set_env(monkeypatch):
    for name in ["MEMORY_ID", "GATEWAY_URL", "CODE_INTERPRETER_ID", "FILES_BUCKET"]:
        monkeypatch.setenv(name, "https://gw.example.com/mcp" if name == "GATEWAY_URL" else "x")


def handle_with(monkeypatch, behaviours, clock=None):
    """service.handle を、にせの Agent で最後まで動かす。behaviours は、試みごとの (使用量, 結果か例外)。"""
    from checker.limits import Deadline

    set_env(monkeypatch)
    session = FakeSession()
    attempts = []

    def factory(**kwargs):
        class FakeAgent:
            event_loop_metrics = SimpleNamespace(accumulated_usage={})

            def __call__(self, content, limits):
                used, outcome = behaviours[len(attempts)]
                attempts.append(dict(limits))
                self.event_loop_metrics.accumulated_usage = used
                if isinstance(outcome, BaseException):
                    raise outcome
                if callable(outcome):
                    outcome()
                    return SimpleNamespace(stop_reason="end_turn", message={"content": [{"text": "late"}]})
                return SimpleNamespace(stop_reason=outcome, message={"content": [{"text": "報告"}]})

        return FakeAgent()

    real = service.run_agent

    def run_agent(request, settings, **kwargs):
        if clock is not None:
            kwargs["deadline"] = Deadline(270, clock)
        return real(request, settings, session=session, agent_factory=factory, **kwargs)

    monkeypatch.setattr(service, "run_agent", run_agent)
    return service.handle(make_payload()), session, attempts


def used(i, o, total=None):
    return {"inputTokens": i, "outputTokens": o, "totalTokens": i + o if total is None else total}


def test_success_carries_usage(monkeypatch):
    response, _, _ = handle_with(monkeypatch, [(used(1200, 300), "end_turn")])
    assert response == {"result": "報告", "usage": {"input_tokens": 1200, "output_tokens": 300}}


def test_usage_sums_failed_first_attempt_and_retry(monkeypatch):
    response, _, attempts = handle_with(
        monkeypatch, [(used(1000, 50), validation_error()), (used(700, 200), "end_turn")]
    )
    assert response == {"result": "報告", "usage": {"input_tokens": 1700, "output_tokens": 250}}
    assert attempts[1]["total_tokens"] == 600_000 - 1050


@pytest.mark.parametrize("stop_reason", ["limit_turns", "limit_total_tokens"])
def test_limit_stop_carries_usage(monkeypatch, stop_reason):
    response, session, _ = handle_with(monkeypatch, [(used(5000, 900), stop_reason)])
    assert set(response) == {"error", "usage"}
    assert response["usage"] == {"input_tokens": 5000, "output_tokens": 900}
    assert session.agentcore.created == []


def test_exception_after_model_call_carries_usage(monkeypatch):
    response, _, _ = handle_with(monkeypatch, [(used(800, 40), RuntimeError("tool blew up"))])
    assert set(response) == {"error", "usage"}
    assert response["usage"] == {"input_tokens": 800, "output_tokens": 40}


def test_timeout_carries_usage(monkeypatch):
    clock = Clock()

    def pass_deadline():
        clock.now = 300.0

    response, _, _ = handle_with(monkeypatch, [(used(900, 10), pass_deadline)], clock=clock)
    assert "タイムアウト" in response["error"]
    assert response["usage"] == {"input_tokens": 900, "output_tokens": 10}


def test_failure_after_deadline_carries_usage(monkeypatch):
    clock2 = Clock()

    def fail_late():
        clock2.now = 300.0
        raise RuntimeError("hook")

    response, _, _ = handle_with(monkeypatch, [(used(10, 1), fail_late)], clock=clock2)
    assert "タイムアウト" in response["error"] and response["usage"] == {"input_tokens": 10, "output_tokens": 1}


def test_cache_tokens_count_as_input(monkeypatch):
    # inputTokens にキャッシュ分が入っていない場合は、合計から出力を引いた値を使う
    response, _, _ = handle_with(monkeypatch, [(used(100, 20, total=1120), "end_turn")])
    assert response["usage"] == {"input_tokens": 1100, "output_tokens": 20}


def test_no_usage_when_model_was_never_reached(monkeypatch):
    assert "usage" not in service.handle(make_payload(thread_id="x"))

    monkeypatch.delenv("MEMORY_ID", raising=False)
    assert "usage" not in service.handle(make_payload())

    set_env(monkeypatch)

    def fail_before_model(request, settings, **kwargs):
        raise RuntimeError("memory unavailable")

    monkeypatch.setattr(service, "run_agent", fail_before_model)
    assert set(service.handle(make_payload())) == {"error"}


def test_broken_usage_collection_never_turns_success_into_error(monkeypatch):
    class Broken:
        def get(self, key):
            raise RuntimeError("metrics changed shape")

        def __bool__(self):
            return True

    response, session, _ = handle_with(monkeypatch, [(Broken(), "end_turn")])
    assert response["result"] == "報告" and "error" not in response
    assert len(session.agentcore.created) == 1

    # 応答に付けるところで失敗しても、結果はそのまま返す
    class BadUsage(service.RunUsage):
        def as_dict(self):
            raise RuntimeError("boom")

    assert service._with_usage({"result": "ok"}, BadUsage()) == {"result": "ok"}


def test_real_strands_metrics_field_names(request_obj):
    """本物の Agent の集計から、入力と出力のトークンを読めることを確かめる。"""
    from strands import Agent

    from checker.tools import FileToolbox, build_tools

    from .test_agent_loop import FakeGateway, Runner, ScriptedModel

    agent = Agent(
        model=ScriptedModel(),
        tools=build_tools(FileToolbox(request_obj, FakeGateway(), "file-tools"), Runner()),
        callback_handler=None,
    )
    agent("go")
    usage = service.RunUsage()
    usage.add_from(agent)
    # にせのモデルは、2 回の呼び出しで、入力 1・出力 1 ずつを報告する
    assert usage.as_dict() == {"input_tokens": 2, "output_tokens": 2}


def test_usage_is_omitted_when_no_counts_were_obtained(monkeypatch):
    # 最初のモデルの呼び出しが断られ、数が 1 つも取れていない。0/0 ではなく、キーごと省く
    response, _, _ = handle_with(monkeypatch, [(used(0, 0), RuntimeError("rejected"))])
    assert set(response) == {"error"}


def test_usage_is_omitted_when_both_attempts_report_nothing(monkeypatch):
    response, _, attempts = handle_with(monkeypatch, [({}, validation_error()), ({}, validation_error())])
    assert set(response) == {"error"} and len(attempts) == 2


def test_usage_is_omitted_on_success_without_counts(monkeypatch):
    response, _, _ = handle_with(monkeypatch, [({}, "end_turn")])
    assert response == {"result": "報告"}


@pytest.mark.parametrize(
    "counts, expected",
    [((5, 0), {"input_tokens": 5, "output_tokens": 0}), ((0, 7), {"input_tokens": 0, "output_tokens": 7})],
)
def test_usage_is_kept_when_one_count_is_positive(monkeypatch, counts, expected):
    response, _, _ = handle_with(monkeypatch, [(used(*counts), RuntimeError("later failure"))])
    assert response["usage"] == expected


def test_usage_kept_when_only_the_retry_has_counts(monkeypatch):
    response, _, _ = handle_with(monkeypatch, [(used(0, 0), validation_error()), (used(700, 200), "end_turn")])
    assert response == {"result": "報告", "usage": {"input_tokens": 700, "output_tokens": 200}}

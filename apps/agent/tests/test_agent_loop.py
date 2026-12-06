"""本物の Strands の Agent を、にせのモデルで回す。ツールの呼び出しが通ることを確かめる。"""

import json

from strands import Agent
from strands.models import Model

from checker.prompt import SYSTEM_PROMPT, build_user_content
from checker.service import _result_text
from checker.tools import FileToolbox, build_tools

from .conftest import PDF, STRANGER, THREAD


class ScriptedModel(Model):
    """1 回目は、添付にない ID と添付の ID でツールを呼び、2 回目に文章を返す。"""

    def __init__(self):
        self.requests = []

    def update_config(self, **model_config):
        pass

    def get_config(self):
        return {"model_id": "scripted"}

    async def structured_output(self, output_model, prompt, system_prompt=None, **kwargs):
        raise NotImplementedError
        yield

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.requests.append({"messages": list(messages), "tool_specs": tool_specs, "system_prompt": system_prompt})
        yield {"messageStart": {"role": "assistant"}}
        if len(self.requests) == 1:
            for index, file_id in enumerate([STRANGER, PDF]):
                yield {
                    "contentBlockStart": {
                        "contentBlockIndex": index,
                        "start": {"toolUse": {"toolUseId": f"t{index}", "name": "get_file_info"}},
                    }
                }
                yield {
                    "contentBlockDelta": {
                        "contentBlockIndex": index,
                        "delta": {"toolUse": {"input": json.dumps({"file_id": file_id})}},
                    }
                }
                yield {"contentBlockStop": {"contentBlockIndex": index}}
            yield {"messageStop": {"stopReason": "tool_use"}}
        else:
            yield {"contentBlockStart": {"contentBlockIndex": 0, "start": {}}}
            yield {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "結論: 1 ページ"}}}
            yield {"contentBlockStop": {"contentBlockIndex": 0}}
            yield {"messageStop": {"stopReason": "end_turn"}}
        yield {
            "metadata": {
                "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
                "metrics": {"latencyMs": 1},
            }
        }


class FakeGateway:
    def __init__(self):
        self.calls = []

    def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        return '{"type": "pdf", "page_count": 1}'


class Runner:
    def run(self, code):
        return "{}"


def test_agent_loop_calls_gateway_only_for_attached_files(request_obj):
    gateway, model = FakeGateway(), ScriptedModel()
    agent = Agent(
        model=model,
        system_prompt=SYSTEM_PROMPT,
        messages=[
            {"role": "user", "content": [{"text": "前の指示"}]},
            {"role": "assistant", "content": [{"text": "前の結果"}]},
        ],
        tools=build_tools(FileToolbox(request_obj, gateway, "file-tools"), Runner()),
        callback_handler=None,
    )
    result = agent(build_user_content(request_obj, lambda f, limit: None))

    assert _result_text(result) == "結論: 1 ページ"
    # 添付にない ID では Gateway を呼ばず、添付の ID にはスレッドの ID を付けて呼ぶ
    assert gateway.calls == [("file-tools___get_file_info", {"thread_id": THREAD, "file_id": PDF})]

    # モデルに見えるツールの定義に、thread_id がない
    assert all("thread_id" not in json.dumps(spec) for spec in model.requests[0]["tool_specs"])
    # 履歴のあとに、今回の指示が続く
    assert [m["role"] for m in model.requests[0]["messages"]] == ["user", "assistant", "user"]
    # 2 回目の要求に、ツールの結果が入っている
    results = [b["toolResult"] for b in model.requests[1]["messages"][-1]["content"] if "toolResult" in b]
    assert len(results) == 2


class LoopingModel(ScriptedModel):
    """いつまでもツールを呼び続けるモデル。"""

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.requests.append(1)
        yield {"messageStart": {"role": "assistant"}}
        yield {
            "contentBlockStart": {
                "contentBlockIndex": 0,
                "start": {"toolUse": {"toolUseId": f"t{len(self.requests)}", "name": "get_file_info"}},
            }
        }
        yield {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"toolUse": {"input": json.dumps({"file_id": PDF})}}}}
        yield {"contentBlockStop": {"contentBlockIndex": 0}}
        yield {"messageStop": {"stopReason": "tool_use"}}
        yield {"metadata": {"usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}, "metrics": {"latencyMs": 1}}}


def test_turn_limit_stops_a_looping_model(request_obj):
    from checker.limits import ToolBudget

    gateway, model = FakeGateway(), LoopingModel()
    agent = Agent(
        model=model,
        tools=build_tools(FileToolbox(request_obj, gateway, "file-tools", budget=ToolBudget(2)), Runner()),
        callback_handler=None,
    )
    result = agent("go", limits={"turns": 4})
    assert result.stop_reason == "limit_turns"
    assert len(model.requests) == 4
    # ツールの上限(2 回)を超えた分は、Gateway に届かない
    assert len(gateway.calls) == 2


def test_deadline_hook_stops_before_the_next_model_call(request_obj):
    import pytest

    from checker.limits import Deadline, DeadlineHook, RunTimeout

    now = [0.0]
    deadline = Deadline(10, lambda: now[0])
    gateway, model = FakeGateway(), LoopingModel()

    class SlowGateway(FakeGateway):
        def call_tool(self, name, arguments):
            now[0] += 6.0  # ツール 1 回で 6 秒かかる
            return super().call_tool(name, arguments)

    gateway = SlowGateway()
    agent = Agent(
        model=model,
        tools=build_tools(FileToolbox(request_obj, gateway, "file-tools", deadline), Runner()),
        callback_handler=None,
        hooks=[hook := DeadlineHook(deadline)],
    )
    # Strands は、フックの例外を EventLoopException に包む(service.run_agent が RunTimeout に直す)
    with pytest.raises(Exception) as raised:
        agent("go", limits={"turns": 50})
    assert isinstance(raised.value, RunTimeout) or isinstance(raised.value.__cause__, RunTimeout)
    # 2 回目のツールのあと(12 秒)で、3 回目のモデルの呼び出しの前に止まる
    assert len(model.requests) == 2 and len(gateway.calls) == 2
    # フックは、モデルを呼んだ回数も数える(やり直しのときに、上限から引く)
    assert hook.turns == 2


def test_total_token_limit_stops_a_looping_model(request_obj):
    from checker.service import RunUsage

    gateway, model = FakeGateway(), LoopingModel()
    agent = Agent(
        model=model,
        tools=build_tools(FileToolbox(request_obj, gateway, "file-tools"), Runner()),
        callback_handler=None,
    )
    # 1 回のモデルの呼び出しで 2 トークン使う
    result = agent("go", limits={"turns": 50, "total_tokens": 6})
    assert result.stop_reason == "limit_total_tokens"
    assert len(model.requests) == 3
    usage = RunUsage()
    usage.add_from(agent)
    assert usage.total_tokens == 6

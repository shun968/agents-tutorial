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

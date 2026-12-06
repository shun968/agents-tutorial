import io
import json

from checker.interpreter import CodeRunner

from .conftest import PDF, PNG, THREAD


class FakeS3:
    def __init__(self):
        self.keys = []
        self.fail_keys = set()

    def get_object(self, Bucket, Key):
        self.keys.append((Bucket, Key))
        if Key in self.fail_keys:
            raise RuntimeError("s3 error")
        return {"Body": io.BytesIO(b"data-" + Key.encode())}


class FailingStream:
    """botocore は、ストリームの中のエラーを、読み取りの際に例外にする。"""

    def __iter__(self):
        from botocore.exceptions import EventStreamError

        raise EventStreamError({"Error": {"Code": "ValidationException", "Message": "bad"}}, "InvokeCodeInterpreter")


class FakeInterpreter:
    def __init__(self, fail_execute=False):
        self.fail_writes = 0
        self.started = []
        self.stopped = []
        self.invocations = []
        self.fail_execute = fail_execute

    def start_code_interpreter_session(self, **kwargs):
        self.started.append(kwargs)
        return {"sessionId": "session-1", "codeInterpreterIdentifier": kwargs["codeInterpreterIdentifier"]}

    def invoke_code_interpreter(self, **kwargs):
        self.invocations.append(kwargs)
        if kwargs["name"] == "executeCode":
            if self.fail_execute:
                return {"stream": FailingStream()}
            return {
                "stream": [
                    {
                        "result": {
                            "content": [{"type": "text", "text": "out"}],
                            "structuredContent": {"stdout": "out", "stderr": "", "exitCode": 0},
                            "isError": False,
                        }
                    }
                ]
            }
        if self.fail_writes > 0:
            self.fail_writes -= 1
            return {"stream": [{"result": {"content": [{"type": "text", "text": "disk full"}], "isError": True}}]}
        return {"stream": [{"result": {"content": [], "isError": False}}]}

    def stop_code_interpreter_session(self, **kwargs):
        self.stopped.append(kwargs)


def make(request_obj, limit=2, **kwargs):
    client, s3 = FakeInterpreter(**kwargs), FakeS3()
    return CodeRunner(client, s3, "ci-1", "bucket", request_obj, limit), client, s3


def test_first_run_starts_session_and_uploads_only_this_threads_files(request_obj):
    runner, client, s3 = make(request_obj)
    output = json.loads(runner.run("print('out')"))
    assert output["stdout"] == "out" and output["exit_code"] == 0 and output["remaining_runs"] == 1

    assert len(client.started) == 1 and client.started[0]["codeInterpreterIdentifier"] == "ci-1"
    assert s3.keys == [("bucket", f"threads/{THREAD}/{PDF}"), ("bucket", f"threads/{THREAD}/{PNG}")]
    writes = [i for i in client.invocations if i["name"] == "writeFiles"]
    assert [w["arguments"]["content"][0]["path"] for w in writes] == [f"{PDF}.pdf", f"{PNG}.png"]
    assert all(i["sessionId"] == "session-1" for i in client.invocations)


def test_call_limit(request_obj):
    runner, client, _ = make(request_obj, limit=2)
    runner.run("1")
    runner.run("2")
    third = json.loads(runner.run("3"))
    assert "error" in third
    assert len([i for i in client.invocations if i["name"] == "executeCode"]) == 2
    # セッションは 1 つだけ
    assert len(client.started) == 1
    assert runner.calls == 2


def test_failed_run_counts_and_returns_error(request_obj):
    runner, _, _ = make(request_obj, limit=1, fail_execute=True)
    assert "error" in json.loads(runner.run("1"))
    assert "error" in json.loads(runner.run("2"))
    assert runner.calls == 1


def test_close_stops_session_once(request_obj):
    runner, client, _ = make(request_obj)
    runner.close()
    assert client.stopped == []
    runner.run("1")
    runner.close()
    runner.close()
    assert client.stopped == [{"codeInterpreterIdentifier": "ci-1", "sessionId": "session-1"}]


def writes(client):
    return [i["arguments"]["content"][0]["path"] for i in client.invocations if i["name"] == "writeFiles"]


def test_failed_upload_is_reported_and_retried_on_next_call(request_obj):
    runner, client, s3 = make(request_obj, limit=5)
    client.fail_writes = 1  # 1 つ目(PDF)の書き込みだけ失敗する

    first = json.loads(runner.run("1"))
    assert first["missing_files"] == [f"{PDF}.pdf"] and "note" in first
    assert first["stdout"] == "out"  # コードは実行される

    second = json.loads(runner.run("2"))
    assert "missing_files" not in second
    # PDF は 2 回試し、PNG は 1 回だけ。セッションは 1 つ
    assert writes(client) == [f"{PDF}.pdf", f"{PNG}.png", f"{PDF}.pdf"]
    assert len(client.started) == 1

    runner.run("3")
    assert len(writes(client)) == 3


def test_file_that_never_uploads_is_named_every_time(request_obj):
    runner, client, s3 = make(request_obj, limit=5)
    s3.fail_keys.add(f"threads/{THREAD}/{PNG}")
    for _ in range(2):
        assert json.loads(runner.run("1"))["missing_files"] == [f"{PNG}.png"]
    assert writes(client) == [f"{PDF}.pdf"]


def test_deadline_and_tool_budget_refuse_runs(request_obj):
    from checker.limits import Deadline, ToolBudget

    now = [0.0]
    client, s3 = FakeInterpreter(), FakeS3()
    budget = ToolBudget(1)
    runner = CodeRunner(client, s3, "ci-1", "bucket", request_obj, 5, Deadline(10, lambda: now[0]), budget)
    assert "stdout" in json.loads(runner.run("1"))
    assert "error" in json.loads(runner.run("2"))  # ツール全体の上限
    assert budget.used == 1 and runner.calls == 1

    now[0] = 11.0
    assert "制限時間" in json.loads(runner.run("3"))["error"]
    assert len([i for i in client.invocations if i["name"] == "executeCode"]) == 1


def test_session_timeout_follows_remaining_deadline(request_obj):
    from checker.limits import Deadline

    def started_with(remaining):
        now = [0.0]
        client = FakeInterpreter()
        runner = CodeRunner(client, FakeS3(), "ci-1", "bucket", request_obj, 5, Deadline(remaining, lambda: now[0]))
        runner.run("1")
        return client.started[0]["sessionTimeoutSeconds"]

    assert started_with(270) == 300
    assert started_with(12.2) == 43
    assert started_with(0.001) == 31
    assert started_with(100_000) == 28_800  # API の上限


def test_session_timeout_without_deadline(request_obj):
    runner, client, _ = make(request_obj)
    runner.run("1")
    assert client.started[0]["sessionTimeoutSeconds"] == 600

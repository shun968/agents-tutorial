import io
import json

from checker.interpreter import CodeRunner

from .conftest import PDF, PNG, THREAD


class FakeS3:
    def __init__(self):
        self.keys = []

    def get_object(self, Bucket, Key):
        self.keys.append((Bucket, Key))
        return {"Body": io.BytesIO(b"data-" + Key.encode())}


class FakeInterpreter:
    def __init__(self, fail_execute=False):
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
                return {"stream": [{"validationException": {"message": "bad"}}]}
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

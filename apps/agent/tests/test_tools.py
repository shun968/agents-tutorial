import json

from checker.tools import FileToolbox, build_tools

from .conftest import OTHER_THREAD, PDF, PNG, STRANGER, THREAD


class FakeGateway:
    def __init__(self):
        self.calls = []

    def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        return '{"ok": true}'


def make(request_obj):
    gateway = FakeGateway()
    return FileToolbox(request_obj, gateway, "file-tools"), gateway


def test_get_file_info_injects_thread_id(request_obj):
    toolbox, gateway = make(request_obj)
    assert toolbox.get_file_info(PDF) == '{"ok": true}'
    assert gateway.calls == [("file-tools___get_file_info", {"thread_id": THREAD, "file_id": PDF})]


def test_unknown_file_id_is_rejected_without_calling_gateway(request_obj):
    toolbox, gateway = make(request_obj)
    for bad in [STRANGER, f"{OTHER_THREAD}/{PDF}", f"../{OTHER_THREAD}/{PDF}", "", None, 1, PDF.upper(), {"x": 1}]:
        assert "error" in json.loads(toolbox.get_file_info(bad))
        assert "error" in json.loads(toolbox.extract_pdf_text(bad))
    assert gateway.calls == []


def test_extract_pdf_text_passes_page_range(request_obj):
    toolbox, gateway = make(request_obj)
    toolbox.extract_pdf_text(PDF, 2, 3)
    toolbox.extract_pdf_text(PDF)
    assert gateway.calls == [
        ("file-tools___extract_pdf_text", {"thread_id": THREAD, "file_id": PDF, "first_page": 2, "last_page": 3}),
        ("file-tools___extract_pdf_text", {"thread_id": THREAD, "file_id": PDF}),
    ]


def test_extract_pdf_text_rejects_png_and_bad_pages(request_obj):
    toolbox, gateway = make(request_obj)
    assert "error" in json.loads(toolbox.extract_pdf_text(PNG))
    for first, last in [(0, None), (-1, None), ("1", None), (True, None), (1.5, None), (3, 2)]:
        assert "error" in json.loads(toolbox.extract_pdf_text(PDF, first, last))
    assert gateway.calls == []


def test_tool_specs_do_not_expose_thread_id_or_keys(request_obj):
    toolbox, _ = make(request_obj)

    class Runner:
        def run(self, code):
            return "ran"

    tools = build_tools(toolbox, Runner())
    specs = {t.tool_name: t.tool_spec for t in tools}
    assert set(specs) == {"get_file_info", "extract_pdf_text", "run_python"}
    assert set(specs["get_file_info"]["inputSchema"]["json"]["properties"]) == {"file_id"}
    assert set(specs["extract_pdf_text"]["inputSchema"]["json"]["properties"]) == {
        "file_id",
        "first_page",
        "last_page",
    }
    assert set(specs["run_python"]["inputSchema"]["json"]["properties"]) == {"code"}
    # 関数として直接呼べる
    assert tools[2](code="print(1)") == "ran"


def test_tool_budget_counts_every_tool_together(request_obj):
    from checker.interpreter import CodeRunner
    from checker.limits import ToolBudget

    from .test_interpreter import FakeInterpreter, FakeS3

    gateway, budget = FakeGateway(), ToolBudget(3)
    toolbox = FileToolbox(request_obj, gateway, "file-tools", budget=budget)
    runner = CodeRunner(FakeInterpreter(), FakeS3(), "ci-1", "bucket", request_obj, 5, budget=budget)
    info, extract, run_python = build_tools(toolbox, runner)

    assert "ok" in info(file_id=PDF)
    assert "ok" in extract(file_id=PDF)
    assert "stdout" in json.loads(run_python(code="1"))
    # 4 回目からは、どのツールも断る
    for output in [info(file_id=PDF), extract(file_id=PDF), run_python(code="2")]:
        assert "15" not in output and "3 回まで" in json.loads(output)["error"]
    assert len(gateway.calls) == 2 and budget.used == 3


def test_deadline_refuses_file_tools(request_obj):
    from checker.limits import Deadline

    now = [0.0]
    gateway = FakeGateway()
    toolbox = FileToolbox(request_obj, gateway, "file-tools", Deadline(10, lambda: now[0]))
    toolbox.get_file_info(PDF)
    now[0] = 10.0
    assert "制限時間" in json.loads(toolbox.get_file_info(PDF))["error"]
    assert "制限時間" in json.loads(toolbox.extract_pdf_text(PDF))["error"]
    assert len(gateway.calls) == 1


def test_identical_extract_is_refused_but_other_ranges_and_failures_are_not(request_obj):
    toolbox, gateway = make(request_obj)
    assert toolbox.extract_pdf_text(PDF, 1, 2) == '{"ok": true}'
    again = json.loads(toolbox.extract_pdf_text(PDF, 1, 2))
    assert "すでに" in again["error"]
    toolbox.extract_pdf_text(PDF, 2, 3)
    toolbox.extract_pdf_text(PDF)
    assert "error" in json.loads(toolbox.extract_pdf_text(PDF))
    assert len(gateway.calls) == 3

    class Failing(FakeGateway):
        def call_tool(self, name, arguments):
            super().call_tool(name, arguments)
            if len(self.calls) == 1:
                raise RuntimeError("temporary")
            return "{}"

    failing = Failing()
    toolbox = FileToolbox(request_obj, failing, "file-tools")
    try:
        toolbox.extract_pdf_text(PDF)
    except RuntimeError:
        pass
    # 失敗した呼び出しは、やり直せる
    assert toolbox.extract_pdf_text(PDF) == "{}"

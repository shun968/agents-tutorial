"""HTTP の取り決め(GET /ping、POST /invocations)を、SDK のアプリ越しに確かめる。AWS は呼ばない。"""

from starlette.testclient import TestClient

import main

from .conftest import make_payload


def test_ping():
    with TestClient(main.app) as client:
        response = client.get("/ping")
    assert response.status_code == 200
    assert response.json()["status"] == "Healthy"


def test_invocation_with_bad_payload_returns_error_json():
    with TestClient(main.app) as client:
        response = client.post("/invocations", json=make_payload(thread_id="x"))
    assert response.status_code == 200
    assert set(response.json()) == {"error"}


def test_invocation_returns_result(monkeypatch):
    monkeypatch.setattr(main, "handle", lambda payload: {"result": "ok"})
    with TestClient(main.app) as client:
        response = client.post("/invocations", json=make_payload())
    assert response.json() == {"result": "ok"}

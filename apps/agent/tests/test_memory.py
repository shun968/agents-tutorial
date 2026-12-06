from datetime import datetime, timedelta, timezone

from checker import memory

from .conftest import RUN, THREAD

T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


def event(minutes, user, assistant):
    payload = []
    if user is not None:
        payload.append({"conversational": {"role": "USER", "content": {"text": user}}})
    if assistant is not None:
        payload.append({"conversational": {"role": "ASSISTANT", "content": {"text": assistant}}})
    return {"eventId": str(minutes), "eventTimestamp": T0 + timedelta(minutes=minutes), "payload": payload}


class FakeMemory:
    def __init__(self, pages):
        self.pages = pages
        self.list_calls = []
        self.created = []

    def list_events(self, **kwargs):
        self.list_calls.append(kwargs)
        index = int(kwargs.get("nextToken", 0))
        page = {"events": self.pages[index]}
        if index + 1 < len(self.pages):
            page["nextToken"] = str(index + 1)
        return page

    def create_event(self, **kwargs):
        self.created.append(kwargs)


def test_load_history_orders_and_pairs():
    client = FakeMemory([[event(2, "q2", "a2")], [event(1, "q1", "a1"), event(3, "q3", None)]])
    messages = memory.load_history(client, "mem-1", THREAD)

    assert [(m["role"], m["content"][0]["text"]) for m in messages] == [
        ("user", "q1"),
        ("assistant", "a1"),
        ("user", "q2"),
        ("assistant", "a2"),
    ]
    first = client.list_calls[0]
    assert (first["memoryId"], first["actorId"], first["sessionId"]) == ("mem-1", "thread", THREAD)
    assert first["includePayloads"] is True
    assert len(client.list_calls) == 2


def test_load_history_clips_long_text():
    client = FakeMemory([[event(1, "q", "x" * 50_000)]])
    messages = memory.load_history(client, "mem-1", THREAD)
    assert len(messages[1]["content"][0]["text"]) <= memory.MAX_HISTORY_TEXT_CHARS


def test_save_turn():
    client = FakeMemory([[]])
    memory.save_turn(client, "mem-1", THREAD, RUN, "指示", "y" * 200_000)
    created = client.created[0]
    assert (created["memoryId"], created["actorId"], created["sessionId"]) == ("mem-1", "thread", THREAD)
    assert created["clientToken"] == RUN
    roles = [p["conversational"]["role"] for p in created["payload"]]
    assert roles == ["USER", "ASSISTANT"]
    assert len(created["payload"][1]["conversational"]["content"]["text"]) <= memory.MAX_EVENT_TEXT_CHARS
